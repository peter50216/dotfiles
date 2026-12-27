#!/usr/bin/env bun
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { cpus, hostname, homedir, loadavg } from "node:os";
import { join } from "node:path";

const home = homedir();
const repo = join(import.meta.dir, "..");
const topics = new Map([
  ["catches", join(repo, "docs/fw-catches.md")],
  ["workload", join(repo, "docs/workload.md")],
  ["chromium", join(home, "projects/dark-skills/local-chromium/SKILL.md")],
]);
const uid = process.getuid!();
const manager = `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service`;
const gib = 2 ** 30;

function read(path: string) {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

function probe(cmd: string[], timeout = 4000) {
  try {
    const r = Bun.spawnSync(cmd, {
      timeout,
      env: { ...process.env, LC_ALL: "C" },
    });
    return {
      ok: r.success,
      output: r.stdout.toString().trim(),
      error: r.success
        ? ""
        : r.stderr.toString().trim().split("\n")[0] ||
          "probe failed or timed out",
    };
  } catch (e) {
    return { ok: false, output: "", error: String(e) };
  }
}

const systemctl = (...args: string[]) =>
  probe(["systemctl", "--user", "--no-pager", ...args]);

// A recursive scan can take a minute. Reuse only recent results from this user.
function tmpUsage() {
  const count = readdirSync("/tmp").length;
  const dir = join(home, ".cache/fw");
  const file = join(dir, "tmp.json");
  try {
    const cached = JSON.parse(read(file));
    if (Date.now() - cached.scannedAt < 300000 && Number.isFinite(cached.bytes))
      return { ...cached, count };
  } catch {}
  const du = probe(["du", "-sx", "-B1", "/tmp"], 120000);
  const bytes = Number(du.output.split(/\s/)[0]) || null;
  const result = { bytes, scannedAt: Date.now(), partial: !du.ok };
  try {
    mkdirSync(dir, { recursive: true });
    if (bytes) writeFileSync(file, JSON.stringify(result));
  } catch {} // A read-only home does not prevent diagnostics.
  return { ...result, count };
}

export function escaped(unit: string) {
  return /^app-(com\.google\.Chrome|org\.chromium\.Chromium)-.*\.scope$/.test(
    unit,
  );
}

function browsers() {
  const rows = [];
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const name = read(`/proc/${pid}/comm`);
    if (
      !/^(chrome|chrome-headless|chromium|chromium-browse|headless_shell)$/.test(
        name,
      )
    )
      continue;
    const group = read(`/proc/${pid}/cgroup`).replace(/^0::/, "");
    rows.push({
      pid: Number(pid),
      name,
      group,
      escaped: group.split("/").some(escaped),
    });
  }
  return rows;
}

function inspectHost() {
  const bus = systemctl("show", "-p", "Version");
  const units = systemctl(
    "list-units",
    "--plain",
    "--no-legend",
    "app-t3code-agents.slice",
    "local-chromium*",
    "app-com.google.Chrome-*.scope",
    "app-org.chromium.Chromium-*.scope",
  );
  const names = units.output
    .split("\n")
    .map((line) => line.split(/\s/)[0]!)
    .filter(Boolean);
  const chrome = browsers();
  const escapedUnits = [
    ...new Set(
      [...names, ...chrome.flatMap((row) => row.group.split("/"))].filter(
        escaped,
      ),
    ),
  ];
  const queue = probe(["workload", "status"]);
  return { bus, units, names, chrome, escapedUnits, queue, tmp: tmpUsage() };
}

type Snapshot = ReturnType<typeof inspectHost>;
function doctor(host: Snapshot) {
  const checks: {
    name: string;
    status: "PASS" | "WARN" | "FAIL";
    detail: string;
    hint?: string;
  }[] = [];
  function check(
    name: string,
    ok: boolean,
    detail: string,
    hint: string,
    warn = false,
  ) {
    checks.push({
      name,
      status: ok ? "PASS" : warn ? "WARN" : "FAIL",
      detail,
      ...(!ok && { hint }),
    });
  }
  check(
    "user bus",
    host.bus.ok,
    host.bus.output || host.bus.error,
    "Check systemctl --user status outside the sandbox.",
  );
  const controllers = read(manager + "/cgroup.subtree_control").split(" ");
  check(
    "cgroup v2",
    ["cpu", "memory", "pids"].every((c) => controllers.includes(c)),
    controllers.join(" "),
    "Check Delegate=cpu memory pids on user@" + uid + ".service.",
  );
  const failed = systemctl("--failed", "--no-legend", "--plain", "list-units");
  check(
    "failed user units",
    failed.ok && !failed.output,
    failed.error ||
      failed.output
        .split("\n")
        .map((line) => line.trim().split(/\s/)[0])
        .join(", ") ||
      "none",
    "Inspect systemctl --user --failed and journalctl --user.",
    true,
  );
  check(
    "Chrome scopes",
    host.units.ok && !host.escapedUnits.length,
    host.escapedUnits.join(", ") || host.units.error || "none escaped",
    "Check fw guide catches before the next browser launch.",
    true,
  );
  const { bytes, count, partial } = host.tmp;
  check(
    "/tmp",
    !!bytes && bytes < 20 * gib && count < 10000,
    `${count} items, ${bytes ? (partial ? "at least " : "") + (bytes / gib).toFixed(1) + " GiB" : "size unknown"}`,
    "Review /tmp at 20 GiB or 10000 items. See fw guide catches.",
    true,
  );
  for (const tool of ["workload", "bun", "node", "uv", "google-chrome"]) {
    const path = Bun.which(tool);
    const version =
      path && tool !== "workload" ? probe([path, "--version"]) : null;
    check(
      tool,
      !!path && (!version || version.ok),
      version?.error || version?.output || path || "missing",
      "Check PATH and install " + tool + ".",
    );
  }
  check(
    "queue",
    host.queue.ok && !!host.queue.output,
    host.queue.error || host.queue.output,
    "Run workload status and inspect the queue directory and lock permissions.",
  );
  for (const file of [
    ".claude/CLAUDE.md",
    ".codex/AGENTS.md",
    ".gemini/GEMINI.md",
  ]) {
    const path = join(home, file);
    let target = "";
    try {
      if (lstatSync(path).isSymbolicLink()) target = realpathSync(path);
    } catch {}
    check(
      file,
      target === join(repo, "config/agent-rules.md"),
      target || "missing or not linked",
      "Back up local edits and apply the dotfiles Home Manager configuration.",
    );
  }
  return checks;
}

function disk(path: string) {
  const fs = statfsSync(path);
  return {
    path,
    totalBytes: fs.blocks * fs.bsize,
    usedBytes: (fs.blocks - fs.bfree) * fs.bsize,
    availableBytes: fs.bavail * fs.bsize,
  };
}

function info(host: Snapshot) {
  const ram = Object.fromEntries(
    [
      ...read("/proc/meminfo").matchAll(
        /^(MemTotal|MemAvailable|SwapTotal|SwapFree):\s+(\d+)/gm,
      ),
    ].map((m) => [m[1] + "Bytes", Number(m[2]) * 1024]),
  );
  const properties =
    "ControlGroup,MemoryCurrent,MemoryHigh,MemoryMax,CPUUsageNSec,CPUQuotaPerSecUSec,TasksCurrent,TasksMax";
  const groups: Record<string, string>[] = host.names.map((unit) => {
    const r = systemctl("show", unit, "-p", properties);
    return {
      unit,
      ...Object.fromEntries(
        r.output
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split("=")),
      ),
      error: r.error,
    };
  });
  const ages = new Map(
    probe(["ps", "-eo", "pid=,etimes="])
      .output.split("\n")
      .map((line) => {
        const [pid, seconds] = line.trim().split(/\s+/);
        return [pid, Number(seconds)] as const;
      }),
  );
  const ports = probe(["ss", "-Hltunp"]);
  const listeners = ports.output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const owners = [...line.matchAll(/"([^"]+)",pid=(\d+)/g)].map((m) => ({
        name: m[1],
        pid: Number(m[2]),
        ageSeconds: ages.get(m[2]) ?? null,
      }));
      return {
        protocol: line.split(/\s+/)[0],
        address: line.split(/\s+/)[4],
        owners,
      };
    });
  const ts = probe(["tailscale", "status", "--json"]);
  let tailscale: {
    state?: string;
    online?: boolean;
    ips?: string[];
    error?: string;
  };
  try {
    const data = JSON.parse(ts.output);
    tailscale = {
      state: data.BackendState,
      online: data.Self?.Online,
      ips: data.TailscaleIPs,
    };
  } catch {
    tailscale = { error: ts.error || "invalid status" };
  }
  return {
    hostname: hostname(),
    cpu: { cores: cpus().length, load: loadavg() },
    ram,
    disks: ["/", home, "/tmp"].map(disk),
    tmp: host.tmp,
    systemd: host.bus,
    groups,
    unitError: host.units.error,
    queue: host.queue,
    chrome: host.chrome,
    escapedUnits: host.escapedUnits,
    listeners,
    portError: ports.error,
    tailscale,
  };
}

function main([command, option, ...extra]: string[]) {
  if (!extra.length && command === "guide") {
    if (!option) {
      for (const [name, path] of topics)
        console.log("fw guide", name, " ", path);
      return 0;
    }
    const path = topics.get(option);
    if (path) {
      const doc = read(path);
      if (doc) console.log(doc);
      else console.error("Cannot read", path);
      return doc ? 0 : 1;
    }
  }
  if (
    extra.length ||
    !["info", "doctor"].includes(command ?? "") ||
    (option && option !== "--json")
  ) {
    console.error(
      "usage: fw info|doctor [--json] | fw guide [catches|workload|chromium]",
    );
    return 2;
  }
  const host = inspectHost();
  if (command === "doctor") {
    const checks = doctor(host);
    if (option) console.log(JSON.stringify({ checks }, null, 2));
    else
      for (const c of checks)
        console.log(
          `[${c.status}] ${c.name}  ${c.detail}${c.hint ? "\n  " + c.hint : ""}`,
        );
    return checks.some((c) => c.status === "FAIL") ? 1 : 0;
  }
  const snapshot = info(host);
  if (option) console.log(JSON.stringify(snapshot, null, 2));
  else {
    if (host.escapedUnits.length)
      console.log("WARN escaped Chrome scopes", ...host.escapedUnits);
    const size = (bytes: unknown) =>
      Number.isFinite(Number(bytes)) && bytes != null
        ? (Number(bytes) / gib).toFixed(2) + " GiB"
        : String(bytes ?? "unknown");
    const { cpu, ram, tmp, tailscale } = snapshot;
    console.log(
      snapshot.hostname,
      cpu.cores,
      "CPUs, load",
      ...cpu.load.map((n) => n.toFixed(2)),
    );
    console.log(
      "RAM available",
      size(ram.MemAvailableBytes),
      "of",
      size(ram.MemTotalBytes),
    );
    console.log(
      "Swap free",
      size(ram.SwapFreeBytes),
      "of",
      size(ram.SwapTotalBytes),
    );
    for (const d of snapshot.disks)
      console.log(
        d.path,
        size(d.usedBytes),
        "used of",
        size(d.totalBytes),
        size(d.availableBytes),
        "available",
      );
    console.log(
      "/tmp",
      tmp.count,
      "items,",
      tmp.partial ? "at least" : "total",
      size(tmp.bytes),
      "as of",
      new Date(tmp.scannedAt).toISOString(),
    );
    console.log("Systemd", host.bus.error || host.bus.output, host.units.error);
    for (const g of snapshot.groups) {
      console.log(
        " ",
        g.unit,
        g.error ||
          `RAM ${size(g.MemoryCurrent)} high ${size(g.MemoryHigh)} max ${size(g.MemoryMax)}, tasks ${g.TasksCurrent}/${g.TasksMax}, CPU ${Number(g.CPUUsageNSec) / 1e9}s quota ${g.CPUQuotaPerSecUSec} us/s`,
      );
    }
    console.log("Queue", host.queue.error || host.queue.output);
    console.log("Chrome processes", host.chrome.length);
    for (const group of new Set(host.chrome.map((p) => p.group)))
      console.log(
        " ",
        group,
        "PIDs",
        host.chrome
          .filter((p) => p.group === group)
          .map((p) => p.pid)
          .join(", "),
      );
    console.log(
      "Listening sockets",
      snapshot.portError || snapshot.listeners.length,
    );
    for (const l of snapshot.listeners)
      console.log(
        " ",
        l.protocol,
        l.address,
        ...l.owners.map(
          (o) => `${o.name} PID ${o.pid} age ${o.ageSeconds ?? "?"}s`,
        ),
      );
    console.log(
      "Tailscale",
      tailscale.error || tailscale.state,
      ...(tailscale.ips ?? []),
    );
  }
  return 0;
}
if (import.meta.main) process.exit(main(process.argv.slice(2)));
