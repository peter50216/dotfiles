import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import { test, expect } from "bun:test";
import {
  admissionReason,
  commandSignature,
  cpuPressure,
  deriveProjectLabel,
  formatCommandLine,
  loadStats,
  MEM_FLOOR_BYTES,
  parseCli,
  pressure,
  recordCommandStat,
} from "../../lib/workload";

test("parseCli normalizes all run forms and preserves command arguments", () => {
  expect(parseCli(["status"])).toEqual({ kind: "status" });
  const args = ["bun", "test", "--", "heavy", "medium", "two words"];
  for (const prefix of [[], ["run"], ["heavy"], ["medium"]]) {
    expect(parseCli([...prefix, "--", ...args])).toEqual({
      kind: "run",
      tier: "auto",
      memory: "6G",
      args,
    });
    expect(parseCli([...prefix, "--"])).toEqual({ kind: "usage" });
    expect(parseCli([...prefix, ...args])).toEqual({ kind: "usage" });
  }
  expect(parseCli([])).toEqual({ kind: "usage" });
  expect(parseCli(["invalid", "--", "true"])).toEqual({ kind: "usage" });
  expect(parseCli(["status", "extra"])).toEqual({ kind: "usage" });
});

test("deriveProjectLabel shares the repo label across jj and T3 worktrees", () => {
  const repo = "/home/peter/projects/t3code";
  const jj = repo + "/.workspaces/feature";
  const t3 = "/home/peter/.t3/worktrees/t3code/t3-32d52be0-5478354814ec96d4";
  for (const cwd of [repo, jj, jj + "/apps/server", t3, t3 + "/apps/server"]) {
    expect(deriveProjectLabel(cwd)).toBe("t3code");
  }
  expect(deriveProjectLabel(repo + "/apps/server")).toBe("server");
  expect(deriveProjectLabel("/projects/my repo/.workspaces/test")).toBe(
    "my_repo",
  );
});

test("memory, PSI and the agent slice can each pause admission", () => {
  expect(pressure("MemAvailable: 4194303 kB", "", 0, 0)).toBe("memory");
  expect(pressure("", "full avg10=5.00", 0, 0)).toBe("psi");
  expect(pressure("", "", 95, 100)).toBe("agents");
  expect(pressure("MemAvailable: 4194304 kB", "full avg10=4.99", 94, 100)).toBe(
    "",
  );
});

test("cpuPressure uses conservative 70% loadavg and 20% CPU PSI thresholds", () => {
  // 8 cores -> floor(8 * 0.70) = 5
  expect(cpuPressure("5.00 4.00 3.00 1/200 123", "", 8)).toBe("cpu-load");
  expect(cpuPressure("4.99 4.00 3.00 1/200 123", "", 8)).toBe("");
  // 2 cores -> max(2, floor(2 * 0.70)) = 2
  expect(cpuPressure("2.00 1.00 1.00 1/100 123", "", 2)).toBe("cpu-load");
  expect(cpuPressure("1.99 1.00 1.00 1/100 123", "", 2)).toBe("");
  // CPU PSI some avg10 >= 20
  expect(
    cpuPressure("1.00 1.00 1.00 1/100 123", "some avg10=20.00 avg60=10.00", 8),
  ).toBe("cpu-psi");
  expect(
    cpuPressure("1.00 1.00 1.00 1/100 123", "some avg10=19.99 avg60=10.00", 8),
  ).toBe("");
});

test("admissionReason enforces empty-queue guarantee, concurrency cap, CPU/memory pressure, ramp-up, and memory budget", () => {
  const GiB = 1024 ** 3;
  const base = {
    running: [] as Array<{ started?: number; estimatedMemoryBytes?: number }>,
    candidateEstimatedMemoryBytes: undefined as number | undefined,
    now: 20_000,
    memoryPressure: "",
    cpuPressure: "",
    memAvailableBytes: 8 * GiB,
    maxConcurrent: 3,
    rampUpMs: 6000,
  };
  // Idle queue admits immediately even if CPU load is high or memory budget is tight
  expect(admissionReason(base)).toBe("");
  expect(admissionReason({ ...base, cpuPressure: "cpu-load" })).toBe("");
  expect(
    admissionReason({
      ...base,
      candidateEstimatedMemoryBytes: 6 * GiB,
      memAvailableBytes: 5 * GiB,
    }),
  ).toBe("");
  // Memory pressure still pauses admission even on empty queue
  expect(admissionReason({ ...base, memoryPressure: "memory" })).toBe(
    "memory_pressure",
  );

  // Active queue checks concurrency_limit, cpu_pressure, ramp_up, memory_budget
  expect(
    admissionReason({
      ...base,
      running: [{ started: 10_000 }],
    }),
  ).toBe("");
  expect(
    admissionReason({
      ...base,
      running: [{ started: 16_000 }],
    }),
  ).toBe("ramp_up");
  expect(
    admissionReason({
      ...base,
      running: [{ started: 10_000 }],
      cpuPressure: "cpu-psi",
    }),
  ).toBe("cpu_pressure");
  expect(
    admissionReason({
      ...base,
      running: [{ started: 1000 }, { started: 2000 }, { started: 3000 }],
    }),
  ).toBe("concurrency_limit");

  // Memory budget reservation: 6 GiB available - 3 GiB candidate = 3 GiB < 4 GiB floor
  expect(
    admissionReason({
      ...base,
      running: [{ started: 1_000 }],
      memAvailableBytes: 6 * GiB,
      candidateEstimatedMemoryBytes: 3 * GiB,
    }),
  ).toBe("memory_budget");
  // Enough headroom: 8 GiB available - 3 GiB candidate = 5 GiB >= 4 GiB floor
  expect(
    admissionReason({
      ...base,
      running: [{ started: 1_000 }],
      memAvailableBytes: 8 * GiB,
      candidateEstimatedMemoryBytes: 3 * GiB,
    }),
  ).toBe("");
  // Unmaterialized budget of a recently started running job reserves memory too
  expect(
    admissionReason({
      ...base,
      running: [{ started: 14_000, estimatedMemoryBytes: 4 * GiB }],
      memAvailableBytes: 5.5 * GiB,
      candidateEstimatedMemoryBytes: 0,
    }),
  ).toBe("memory_budget");
  // Slice memory.high budget check
  expect(
    admissionReason({
      ...base,
      running: [{ started: 1_000 }],
      memAvailableBytes: 16 * GiB,
      sliceCurrentBytes: 7 * GiB,
      sliceHighBytes: 10 * GiB,
      candidateEstimatedMemoryBytes: 3 * GiB,
    }),
  ).toBe("memory_budget");
});

test("commandSignature produces stable secret-free keys and recordCommandStat persists atomically", () => {
  expect(
    commandSignature("t3code", ["vp", "run", "check:changed", "--filter", "x"]),
  ).toBe("t3code::vp run check:changed");
  expect(
    commandSignature("t3code", ["vp", "test", "apps/server/src/foo.test.ts"]),
  ).toBe("t3code::vp test");
  expect(commandSignature("dotfiles", ["mise", "run", "check"])).toBe(
    "dotfiles::mise run check",
  );
  expect(
    commandSignature("dotfiles", ["sh", "-c", "TOKEN=secret echo hi"]),
  ).toBe("dotfiles::sh");
  expect(
    commandSignature("myrepo", ["cargo", "test", "-p", "my-crate"]),
  ).toBe("myrepo::cargo test");

  const dir = mkdtempSync("/tmp/workload-stats-");
  const statsPath = dir + "/stats.json";
  try {
    expect(loadStats(statsPath)).toEqual({});
    const first = recordCommandStat(
      statsPath,
      "t3code::vp test",
      1_000_000_000,
      5000,
      100,
    );
    expect(first).toEqual({
      peakBytes: 1_000_000_000,
      avgDurationMs: 5000,
      samples: 1,
      updatedAt: 100,
    });
    // Higher spike adapts immediately
    const second = recordCommandStat(
      statsPath,
      "t3code::vp test",
      2_000_000_000,
      7000,
      200,
    );
    expect(second!.peakBytes).toBe(2_000_000_000);
    expect(second!.avgDurationMs).toBe(5600);
    expect(second!.samples).toBe(2);
    // Lighter run decays slowly (0.9 * 2e9 + 0.1 * 1e9 = 1.9e9)
    const third = recordCommandStat(
      statsPath,
      "t3code::vp test",
      1_000_000_000,
      3000,
      300,
    );
    expect(third!.peakBytes).toBe(1_900_000_000);
    expect(third!.samples).toBe(3);
    expect(loadStats(statsPath)["t3code::vp test"]).toEqual(third);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the first success sets the duration after a failed run", () => {
  const dir = mkdtempSync("/tmp/workload-stats-");
  const path = dir + "/stats.json";
  const sig = "t3code::bun test";
  try {
    expect(recordCommandStat(path, sig, 100, undefined, 10)).toEqual({
      peakBytes: 100,
      avgDurationMs: 0,
      samples: 1,
      updatedAt: 10,
    });
    expect(recordCommandStat(path, sig, 200, 5000, 20)).toEqual({
      peakBytes: 200,
      avgDurationMs: 5000,
      samples: 2,
      updatedAt: 20,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T3 jobs share estimates and a non-zero exit updates only peak memory", async () => {
  const dir = mkdtempSync("/tmp/workload-test-");
  const cwd = dir + "/.t3/worktrees/t3code/t3-abcdef/apps/server";
  const statsPath = dir + "/stats.json";
  const sig = "t3code::sh";
  try {
    mkdirSync(cwd, { recursive: true });
    for (const [raw, expected] of [
      ["5000.6", 5001],
      ["0.2", 1],
      ["0", undefined],
      ["-1", undefined],
      ["1e999", undefined],
      [undefined, undefined],
    ] as const) {
      // JSON.parse reads 1e999 as Infinity.
      const duration = raw ? `,"avgDurationMs":${raw}` : "";
      writeFileSync(
        statsPath,
        `{"${sig}":{"peakBytes":1,"samples":2,"updatedAt":10${duration}}}`,
      );
      const child = Bun.spawn(
        [
          process.execPath,
          import.meta.dir + "/fixture.ts",
          "--",
          "--",
          "sh",
          "-c",
          "echo ready; read release; exit 42",
        ],
        {
          cwd,
          env: {
            ...process.env,
            TEST_QUEUE: dir,
            WORKLOAD_STATS_PATH: statsPath,
          },
          stdin: "pipe",
        },
      );
      try {
        expect((await child.stdout.getReader().read()).value).toBeDefined();
        const [job] = JSON.parse(readFileSync(dir + "/queue.json", "utf8")).jobs;
        expect(job.project).toBe("t3code");
        expect(job.estimatedMemoryBytes).toBe(1);
        if (expected === undefined) {
          expect(job).not.toHaveProperty("estimatedDurationMs");
        } else {
          expect(job.estimatedDurationMs).toBe(expected);
        }
      } finally {
        child.stdin.end();
        await child.exited;
      }
      expect(child.exitCode).toBe(42);
      const stat = loadStats(statsPath)[sig]!;
      expect(stat.peakBytes).toBeGreaterThan(1);
      expect(stat.samples).toBe(3);
      expect(stat.updatedAt).toBeGreaterThan(10);
      expect(stat.avgDurationMs).toBe(expected === undefined ? 0 : Number(raw));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FIFO, cancellation, nested execution and exit status", async () => {
  const dir = mkdtempSync("/tmp/workload-test-");
  const cli = [process.execPath, import.meta.dir + "/fixture.ts", "--"];
  const run = (...args: string[]) =>
    Bun.spawn([...cli, ...args], {
      env: {
        ...process.env,
        TEST_QUEUE: dir,
        WORKLOAD_STATS_PATH: dir + "/stats.json",
        WORKLOAD_KEEP_SESSION: "0",
        WORKLOAD_MAX_CONCURRENT: "1",
        WORKLOAD_RAMP_UP_MS: "0",
      },
      stderr: "pipe",
    });
  async function waitFor(check: () => boolean) {
    for (let i = 0; i < 150; i++) {
      if (check()) return;
      await Bun.sleep(20);
    }
    throw Error("Queue did not reach expected state");
  }
  const start = (name: string) =>
    run(
      "--",
      "sh",
      "-c",
      `touch ${dir}/${name}; while ! test -e ${dir}/release; do sleep 0.05; done`,
    );
  const first = start("first");
  try {
    await waitFor(() => existsSync(dir + "/first"));
    const cancelled = start("cancelled");
    expect((await cancelled.stderr.getReader().read()).value).toBeDefined();
    const last = start("last");
    expect((await last.stderr.getReader().read()).value).toBeDefined();
    const status = await new Response(run("status").stdout).text();
    expect(status).toContain("WAIT #2");
    expect(status).not.toMatch(/^(?:RUNNING|WAIT #\d+) (?:auto|heavy|medium) /m);
    cancelled.kill("SIGTERM");
    expect(await cancelled.exited).toBe(143);
    expect(existsSync(dir + "/last")).toBe(false);
    writeFileSync(dir + "/release", "");
    expect(await first.exited).toBe(0);
    expect(await last.exited).toBe(0);
    expect(existsSync(dir + "/cancelled")).toBe(false);
    // Nested commands reuse the outer slot across tier aliases
    expect(
      await run("medium", "--", ...cli, "heavy", "--", "sh", "-c", "exit 42")
        .exited,
    ).toBe(42);
    expect(await new Response(run("status").stdout).text()).toBe("Idle\n");
  } finally {
    writeFileSync(dir + "/release", "");
    await first.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);

test("a killed CLI leaves the slot with its foreground command", async () => {
  const dir = mkdtempSync("/tmp/workload-test-");
  const run = (...args: string[]) =>
    Bun.spawn(
      [process.execPath, import.meta.dir + "/fixture.ts", "--", ...args],
      {
      env: {
        ...process.env,
        TEST_QUEUE: dir,
        WORKLOAD_STATS_PATH: dir + "/stats.json",
        WORKLOAD_KEEP_SESSION: "0",
        WORKLOAD_MAX_CONCURRENT: "1",
        WORKLOAD_RAMP_UP_MS: "0",
      },
      stderr: "pipe",
    });
  const first = run(
    "--",
    "sh",
    "-c",
    `echo ready; while ! test -e ${dir}/release; do sleep 0.05; done`,
  );
  try {
    expect((await first.stdout.getReader().read()).value).toBeDefined();
    first.kill("SIGKILL");
    await first.exited;
    expect(await new Response(run("status").stdout).text()).toContain(
      "RUNNING",
    );
    writeFileSync(dir + "/release", "");
    expect(await run("--", "true").exited).toBe(0);
  } finally {
    writeFileSync(dir + "/release", "");
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);

test("all run forms use the auto tier and share the concurrency limit", async () => {
  const dir = mkdtempSync("/tmp/workload-test-");
  const cli = [process.execPath, import.meta.dir + "/fixture.ts", "--"];
  const run = (prefix: string[]) =>
    Bun.spawn(
      [
        ...cli,
        ...prefix,
        "sh",
        "-c",
        `echo ready; while ! test -e ${dir}/release; do sleep 0.05; done`,
      ],
      {
        env: {
          ...process.env,
          TEST_QUEUE: dir,
          WORKLOAD_STATS_PATH: dir + "/stats.json",
          WORKLOAD_KEEP_SESSION: "0",
          WORKLOAD_MAX_CONCURRENT: "4",
          WORKLOAD_RAMP_UP_MS: "0",
        },
        stderr: "pipe",
      },
    );
  const children: ReturnType<typeof Bun.spawn>[] = [];
  try {
    const j1 = run(["heavy", "--"]);
    children.push(j1);
    expect((await j1.stdout.getReader().read()).value).toBeDefined();

    // heavy no longer blocks subsequent jobs
    const j2 = run(["--"]);
    children.push(j2);
    expect((await j2.stdout.getReader().read()).value).toBeDefined();

    const j3 = run(["run", "--"]);
    children.push(j3);
    expect((await j3.stdout.getReader().read()).value).toBeDefined();

    const j4 = run(["medium", "--"]);
    children.push(j4);
    expect((await j4.stdout.getReader().read()).value).toBeDefined();

    // 5th job hits maxConcurrent=4
    const j5 = run(["--"]);
    children.push(j5);
    expect(
      new TextDecoder().decode((await j5.stderr.getReader().read()).value),
    ).toContain("concurrency_limit");

    const queue = JSON.parse(readFileSync(dir + "/queue.json", "utf8")) as {
      jobs: Array<{ tier: string; started?: number; waitReason?: string }>;
    };
    expect(queue.jobs).toHaveLength(5);
    expect(queue.jobs.every((j) => j.tier === "auto")).toBe(true);
    expect(
      queue.jobs.slice(0, 4).every((j) => typeof j.started === "number"),
    ).toBe(true);
    expect(queue.jobs[4]!.started).toBeUndefined();
    expect(queue.jobs[4]!.waitReason).toBe("concurrency_limit");

    writeFileSync(dir + "/release", "");
    expect(await Promise.all(children.map((c) => c.exited))).toEqual([
      0, 0, 0, 0, 0,
    ]);
  } finally {
    writeFileSync(dir + "/release", "");
    await Promise.all(children.map((c) => c.exited));
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);

test("staggered ramp-up delays the second job until the window elapses", async () => {
  const dir = mkdtempSync("/tmp/workload-test-");
  const cli = [process.execPath, import.meta.dir + "/fixture.ts", "--"];
  const start = () =>
    Bun.spawn(
      [
        ...cli,
        "--",
        "sh",
        "-c",
        `echo ready; while ! test -e ${dir}/release; do sleep 0.05; done`,
      ],
      {
        env: {
          ...process.env,
          TEST_QUEUE: dir,
          WORKLOAD_STATS_PATH: dir + "/stats.json",
          WORKLOAD_KEEP_SESSION: "0",
          WORKLOAD_MAX_CONCURRENT: "3",
          WORKLOAD_RAMP_UP_MS: "400",
        },
        stderr: "pipe",
      },
    );
  const first = start();
  const children = [first];
  try {
    expect((await first.stdout.getReader().read()).value).toBeDefined();
    const t0 = Date.now();
    const second = start();
    children.push(second);
    expect(
      new TextDecoder().decode((await second.stderr.getReader().read()).value),
    ).toContain("ramp_up");
    // Second job should start automatically once the 400ms window passes, even while first is still running
    expect((await second.stdout.getReader().read()).value).toBeDefined();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(350);
    writeFileSync(dir + "/release", "");
    expect(await Promise.all(children.map((c) => c.exited))).toEqual([0, 0]);
  } finally {
    writeFileSync(dir + "/release", "");
    await Promise.all(children.map((c) => c.exited));
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);

test("memory pressure pauses idle queue; CPU saturation and memory_budget pause additional concurrent jobs", async () => {
  const dir = mkdtempSync("/tmp/workload-test-");
  const statsPath = dir + "/stats.json";
  const cli = [process.execPath, import.meta.dir + "/fixture.ts", "--"];
  const run = (...args: string[]) =>
    Bun.spawn([...cli, ...args], {
      env: {
        ...process.env,
        TEST_QUEUE: dir,
        WORKLOAD_STATS_PATH: statsPath,
        WORKLOAD_KEEP_SESSION: "0",
        WORKLOAD_MAX_CONCURRENT: "3",
        WORKLOAD_RAMP_UP_MS: "0",
      },
      stderr: "pipe",
    });
  const start = () =>
    run(
      "--",
      "sh",
      "-c",
      `echo ready; while ! test -e ${dir}/release; do sleep 0.05; done`,
    );
  const children: ReturnType<typeof Bun.spawn>[] = [];
  try {
    // Memory pressure pauses head even when queue is empty
    writeFileSync(dir + "/pause", "");
    writeFileSync(dir + "/pause-cpu", "");
    const first = start();
    children.push(first);
    expect(
      new TextDecoder().decode((await first.stderr.getReader().read()).value),
    ).toContain("memory_pressure");
    expect(await new Response(run("status").stdout).text()).toContain(
      "WAIT #1",
    );

    // Clearing memory pressure lets the 1st job start even while CPU pressure is high
    rmSync(dir + "/pause");
    expect((await first.stdout.getReader().read()).value).toBeDefined();

    // A 2nd concurrent job waits on cpu_pressure while pause-cpu is present
    const second = start();
    children.push(second);
    expect(
      new TextDecoder().decode((await second.stderr.getReader().read()).value),
    ).toContain("cpu_pressure");
    expect(await new Response(run("status").stdout).text()).toContain(
      "Admission paused: cpu-load",
    );

    // Clearing CPU pressure admits the 2nd job concurrently
    rmSync(dir + "/pause-cpu");
    expect((await second.stdout.getReader().read()).value).toBeDefined();

    // Release first two so stats.json learns peak memory for `sh`
    writeFileSync(dir + "/release", "");
    expect(await Promise.all(children.map((c) => c.exited))).toEqual([0, 0]);
    children.length = 0;
    rmSync(dir + "/release");

    const learned = loadStats(statsPath);
    const sig = Object.keys(learned).find((k) => k.endsWith("::sh"));
    expect(sig).toBeDefined();
    expect(learned[sig!]!.peakBytes).toBeGreaterThan(0);
    expect(learned[sig!]!.avgDurationMs).toBeGreaterThan(0);

    // Seed a 3 GiB learned peak and 5 GiB MemAvailable -> 2nd job blocked by memory_budget
    const seeded = recordCommandStat(statsPath, sig!, 3 * 1024 ** 3, 1000);
    writeFileSync(
      dir + "/mem-available-bytes",
      String(MEM_FLOOR_BYTES + 1024 ** 3),
    );
    const third = start();
    children.push(third);
    expect((await third.stdout.getReader().read()).value).toBeDefined();

    const fourth = start();
    children.push(fourth);
    expect(
      new TextDecoder().decode((await fourth.stderr.getReader().read()).value),
    ).toContain("memory_budget");

    const queue = JSON.parse(readFileSync(dir + "/queue.json", "utf8")) as {
      jobs: Array<{
        estimatedMemoryBytes?: number;
        estimatedDurationMs?: number;
        waitReason?: string;
        started?: number;
      }>;
    };
    expect(queue.jobs[0]!.estimatedMemoryBytes).toBe(3 * 1024 ** 3);
    expect(queue.jobs[1]!.estimatedMemoryBytes).toBe(3 * 1024 ** 3);
    expect(queue.jobs[0]!.estimatedDurationMs).toBe(seeded!.avgDurationMs);
    expect(queue.jobs[1]!.estimatedDurationMs).toBe(seeded!.avgDurationMs);
    expect(queue.jobs[1]!.waitReason).toBe("memory_budget");

    // Increasing MemAvailable allows the 4th job to start concurrently
    writeFileSync(
      dir + "/mem-available-bytes",
      String(MEM_FLOOR_BYTES + 8 * 1024 ** 3),
    );
    expect((await fourth.stdout.getReader().read()).value).toBeDefined();

    writeFileSync(dir + "/release", "");
    expect(await Promise.all(children.map((c) => c.exited))).toEqual([0, 0]);
  } finally {
    rmSync(dir + "/pause", { force: true });
    rmSync(dir + "/pause-cpu", { force: true });
    writeFileSync(dir + "/release", "");
    await Promise.all(children.map((c) => c.exited));
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

test("jobs run at lowered nice priority without a 6-core CPU affinity cap", async () => {
  const dir = mkdtempSync("/tmp/workload-test-");
  try {
    const parentNice = Number(
      Bun.spawnSync(["ps", "-o", "ni=", "-p", String(process.pid)])
        .stdout.toString()
        .trim(),
    );
    const parentCpus = readFileSync("/proc/self/status", "utf8")
      .match(/^Cpus_allowed_list:\s*(.+)$/m)?.[1]
      ?.trim();
    const child = Bun.spawn(
      [
        process.execPath,
        import.meta.dir + "/fixture.ts",
        "--",
        "heavy",
        "--",
        "sh",
        "-c",
        "ps -o ni= -p $$; grep '^Cpus_allowed_list:' /proc/self/status",
      ],
      {
        env: {
          ...process.env,
          TEST_QUEUE: dir,
          WORKLOAD_STATS_PATH: dir + "/stats.json",
          WORKLOAD_KEEP_SESSION: "0",
        },
      },
    );
    const output = (await new Response(child.stdout).text()).trim().split("\n");
    expect(await child.exited).toBe(0);
    const childNice = Number(output[0]!.trim());
    const childCpus = output[1]!
      .replace(/^Cpus_allowed_list:\s*/, "")
      .trim();
    expect(childNice).toBe(Math.min(19, parentNice + 10));
    expect(childCpus).toBe(parentCpus);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a session supervisor can reach the foreground command", async () => {
  const dir = mkdtempSync("/tmp/workload-test-");
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        import.meta.dir + "/fixture.ts",
        "--",
        "--",
        "sh",
        "-c",
        "ps -o sid= -p $$",
      ],
      {
        env: {
          ...process.env,
          TEST_QUEUE: dir,
          WORKLOAD_STATS_PATH: dir + "/stats.json",
          WORKLOAD_KEEP_SESSION: "1",
        },
      },
    );
    const expected = Bun.spawnSync([
      "ps",
      "-o",
      "sid=",
      "-p",
      String(process.pid),
    ])
      .stdout.toString()
      .trim();
    expect((await new Response(child.stdout).text()).trim()).toBe(expected);
    expect(await child.exited).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TERM retains the slot until the command finishes cleanup", async () => {
  const dir = mkdtempSync("/tmp/workload-test-");
  const run = (...args: string[]) =>
    Bun.spawn(
      [process.execPath, import.meta.dir + "/fixture.ts", "--", ...args],
      {
      env: {
        ...process.env,
        TEST_QUEUE: dir,
        WORKLOAD_STATS_PATH: dir + "/stats.json",
        WORKLOAD_KEEP_SESSION: "0",
      },
      stderr: "pipe",
    });
  const first = run(
    "--",
    "sh",
    "-c",
    `trap 'sleep 0.3; touch ${dir}/clean; exit 0' TERM; echo ready; while ! test -e ${dir}/release; do sleep 0.1; done`,
  );
  try {
    expect((await first.stdout.getReader().read()).value).toBeDefined();
    first.kill("SIGTERM");
    expect(await first.exited).toBe(143);
    expect(existsSync(dir + "/clean")).toBe(true);
    expect(existsSync(dir + "/stats.json")).toBe(false);
  } finally {
    writeFileSync(dir + "/release", "");
    await first.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);

test("queue.json records cwd and optional trimmed threadId", async () => {
  const dir = mkdtempSync("/tmp/workload-test-");
  const workdir = mkdtempSync("/tmp/workload-cwd-");
  const run = (env: Record<string, string | undefined>, release: string) => {
    const merged: Record<string, string | undefined> = {
      ...process.env,
      TEST_QUEUE: dir,
      WORKLOAD_STATS_PATH: dir + "/stats.json",
      WORKLOAD_KEEP_SESSION: "0",
      WORKLOAD_MAX_CONCURRENT: "2",
      WORKLOAD_RAMP_UP_MS: "0",
      ...env,
    };
    for (const [k, v] of Object.entries(merged)) {
      if (v === undefined) delete merged[k];
    }
    return Bun.spawn(
      [
        process.execPath,
        import.meta.dir + "/fixture.ts",
        "--",
        "medium",
        "--",
        "sh",
        "-c",
        `echo ready; while ! test -e ${dir}/${release}; do sleep 0.05; done`,
      ],
      { cwd: workdir, env: merged, stderr: "pipe" },
    );
  };
  const children: ReturnType<typeof Bun.spawn>[] = [];
  try {
    const withThread = run({ T3_THREAD_ID: "  thread-123  " }, "rel1");
    children.push(withThread);
    expect((await withThread.stdout.getReader().read()).value).toBeDefined();

    const withoutThread = run({ T3_THREAD_ID: undefined }, "rel2");
    children.push(withoutThread);
    expect((await withoutThread.stdout.getReader().read()).value).toBeDefined();

    const emptyThread = run({ T3_THREAD_ID: "   " }, "rel3");
    children.push(emptyThread);
    expect((await emptyThread.stderr.getReader().read()).value).toBeDefined();

    const queue = JSON.parse(readFileSync(dir + "/queue.json", "utf8")) as {
      jobs: Array<Record<string, unknown>>;
    };
    expect(queue.jobs).toHaveLength(3);

    const [first, second, third] = queue.jobs;
    expect(first!.cwd).toBe(workdir);
    expect(first).not.toHaveProperty("estimatedDurationMs");
    expect(first!.threadId).toBe("thread-123");
    expect(typeof first!.id).toBe("string");
    expect(first!.tier).toBe("auto");
    expect(typeof first!.agent).toBe("string");
    expect(typeof first!.project).toBe("string");
    expect(first!.command).toBe("sh");
    expect(typeof first!.commandLine).toBe("string");
    expect(String(first!.commandLine)).toMatch(/^sh -c '/);
    expect(typeof first!.queued).toBe("number");
    expect(typeof first!.started).toBe("number");

    expect(second!.cwd).toBe(workdir);
    expect("threadId" in second!).toBe(false);

    expect(third!.cwd).toBe(workdir);
    expect("threadId" in third!).toBe(false);
    expect(third!.started).toBeUndefined();
  } finally {
    for (const name of ["rel1", "rel2", "rel3"])
      writeFileSync(dir + "/" + name, "");
    await Promise.all(children.map((child) => child.exited));
    rmSync(dir, { recursive: true, force: true });
    rmSync(workdir, { recursive: true, force: true });
  }
}, 10000);

test("formatCommandLine quotes shell metacharacters and keeps simple args clean", () => {
  expect(formatCommandLine(["bun", "test", "tests/workload"])).toBe(
    "bun test tests/workload",
  );
  expect(
    formatCommandLine(["rg", "-n", "hello world", "it's", "", "a;b"]),
  ).toBe("rg -n 'hello world' 'it'\\''s' '' 'a;b'");
});

test("formatCommandLine redacts sensitive flags, env vars, headers, bearer tokens, and URL credentials", () => {
  expect(
    formatCommandLine([
      "curl",
      "--token",
      "tok123",
      "--password=pw123",
      "--secret",
      "sec123",
      "--api-key",
      "ak123",
      "--apikey=ak456",
      "--auth",
      "auth123",
      "-H",
      "Authorization: Bearer eyJhbGciOi.payload.sig",
      "https://alice:hunter2@example.com/api",
    ]),
  ).toBe(
    "curl --token [REDACTED] --password=[REDACTED] --secret [REDACTED] --api-key [REDACTED] --apikey=[REDACTED] --auth [REDACTED] -H 'Authorization: Bearer [REDACTED]' https://[REDACTED]@example.com/api",
  );

  expect(
    formatCommandLine([
      "env",
      "NODE_ENV=test",
      "KEY=k1",
      "TOKEN=t1",
      "SECRET=s1",
      "PASSWORD=p1",
      "AUTHORIZATION=Bearer abc",
      "GITHUB_TOKEN=ghp_123",
      "bun",
      "test",
    ]),
  ).toBe(
    "env NODE_ENV=test KEY=[REDACTED] TOKEN=[REDACTED] SECRET=[REDACTED] PASSWORD=[REDACTED] AUTHORIZATION=[REDACTED] GITHUB_TOKEN=[REDACTED] bun test",
  );

  expect(
    formatCommandLine(["ssh", "ssh://git@github.com/org/repo"]),
  ).toBe("ssh ssh://git@github.com/org/repo");

  expect(
    formatCommandLine([
      "sh",
      "-c",
      "API_KEY=secret123 curl --token tok999 https://u:p@host.test/v1",
    ]),
  ).toBe(
    "sh -c 'API_KEY=[REDACTED] curl --token [REDACTED] https://[REDACTED]@host.test/v1'",
  );
});

test("formatCommandLine redacts -p only for password-taking commands", () => {
  expect(formatCommandLine(["mysql", "-u", "root", "-p", "s3cr3t"])).toBe(
    "mysql -u root -p [REDACTED]",
  );
  expect(formatCommandLine(["mysql", "-ps3cr3t"])).toBe("mysql -p[REDACTED]");
  expect(
    formatCommandLine(["docker", "login", "-u", "alice", "-p", "s3cr3t"]),
  ).toBe("docker login -u alice -p [REDACTED]");
  expect(formatCommandLine(["cargo", "test", "-p", "my-crate"])).toBe(
    "cargo test -p my-crate",
  );
  expect(
    formatCommandLine(["docker", "run", "-p", "8080:80", "nginx"]),
  ).toBe("docker run -p 8080:80 nginx");
  expect(
    formatCommandLine(["curl", "-u", "alice:s3cr3t", "https://example.com"]),
  ).toBe("curl -u alice:[REDACTED] https://example.com");
});

test("formatCommandLine truncates long command lines cleanly", () => {
  const longArg = "a".repeat(600);
  const formatted = formatCommandLine(["echo", longArg]);
  expect(formatted.length).toBe(512);
  expect(formatted.endsWith("…")).toBe(true);
});

test("queue.json records sanitized commandLine while preserving command", async () => {
  const dir = mkdtempSync("/tmp/workload-test-");
  const child = Bun.spawn(
    [
      process.execPath,
      import.meta.dir + "/fixture.ts",
      "medium",
      "--",
      "sh",
      "-c",
      `TOKEN=supersecret echo ready; while ! test -e ${dir}/rel; do sleep 0.05; done`,
    ],
    {
      env: {
        ...process.env,
        TEST_QUEUE: dir,
        WORKLOAD_STATS_PATH: dir + "/stats.json",
        WORKLOAD_KEEP_SESSION: "0",
      },
      stderr: "pipe",
    },
  );
  try {
    expect((await child.stdout.getReader().read()).value).toBeDefined();
    const queue = JSON.parse(readFileSync(dir + "/queue.json", "utf8")) as {
      jobs: Array<Record<string, unknown>>;
    };
    expect(queue.jobs).toHaveLength(1);
    expect(queue.jobs[0]!.command).toBe("sh");
    expect(String(queue.jobs[0]!.commandLine)).toContain("TOKEN=[REDACTED]");
    expect(String(queue.jobs[0]!.commandLine)).not.toContain("supersecret");
  } finally {
    writeFileSync(dir + "/rel", "");
    await child.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);
