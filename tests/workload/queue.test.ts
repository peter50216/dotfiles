import {
  mkdtempSync,
  readFileSync,
  rmSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import { test, expect } from "bun:test";
import { admit, pressure } from "../../lib/workload";
test("a heavy job runs alone", () => {
  expect(admit([], "heavy")).toBe(true);
  expect(admit(["heavy"], "medium")).toBe(false);
  expect(admit(["heavy"], "heavy")).toBe(false);
  expect(admit(["medium"], "heavy")).toBe(false);
});
test("at most two medium jobs run together", () => {
  expect(admit(["medium"], "medium")).toBe(true);
  expect(admit(["medium", "medium"], "medium")).toBe(false);
});
test("memory, PSI and the agent slice can each pause admission", () => {
  expect(pressure("MemAvailable: 4194303 kB", "", 0, 0)).toBe("memory");
  expect(pressure("", "full avg10=5.00", 0, 0)).toBe("psi");
  expect(pressure("", "", 95, 100)).toBe("agents");
  expect(pressure("MemAvailable: 4194304 kB", "full avg10=4.99", 94, 100)).toBe(
    "",
  );
});

test("FIFO, cancellation, nested execution and exit status", async () => {
  const dir = mkdtempSync("/tmp/workload-test-");
  const cli = [process.execPath, import.meta.dir + "/fixture.ts"];
  const run = (...args: string[]) =>
    Bun.spawn([...cli, ...args], {
      env: { ...process.env, TEST_QUEUE: dir, WORKLOAD_KEEP_SESSION: "0" },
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
      "heavy",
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
    cancelled.kill("SIGTERM");
    expect(await cancelled.exited).toBe(143);
    expect(existsSync(dir + "/last")).toBe(false);
    writeFileSync(dir + "/release", "");
    expect(await first.exited).toBe(0);
    expect(await last.exited).toBe(0);
    expect(existsSync(dir + "/cancelled")).toBe(false);
    expect(
      await run("heavy", "--", ...cli, "heavy", "--", "sh", "-c", "exit 42")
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
    Bun.spawn([process.execPath, import.meta.dir + "/fixture.ts", ...args], {
      env: { ...process.env, TEST_QUEUE: dir, WORKLOAD_KEEP_SESSION: "0" },
      stderr: "pipe",
    });
  const first = run(
    "heavy",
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
    expect(await run("heavy", "--", "true").exited).toBe(0);
  } finally {
    writeFileSync(dir + "/release", "");
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);

test("pressure pauses the head and two medium jobs share capacity", async () => {
  const dir = mkdtempSync("/tmp/workload-test-");
  const cli = [process.execPath, import.meta.dir + "/fixture.ts"];
  const run = (...args: string[]) =>
    Bun.spawn([...cli, ...args], {
      env: { ...process.env, TEST_QUEUE: dir, WORKLOAD_KEEP_SESSION: "0" },
      stderr: "pipe",
    });
  const start = () =>
    run(
      "medium",
      "--",
      "sh",
      "-c",
      `echo ready; while ! test -e ${dir}/release; do sleep 0.05; done`,
    );
  writeFileSync(dir + "/pause", "");
  const first = start();
  try {
    expect(
      new TextDecoder().decode((await first.stderr.getReader().read()).value),
    ).toContain("psi");
    expect(await new Response(run("status").stdout).text()).toContain(
      "WAIT #1",
    );
    rmSync(dir + "/pause");
    expect((await first.stdout.getReader().read()).value).toBeDefined();
    const second = start();
    expect((await second.stdout.getReader().read()).value).toBeDefined();
    const third = start();
    expect(
      new TextDecoder().decode((await third.stderr.getReader().read()).value),
    ).toContain("capacity");
    writeFileSync(dir + "/release", "");
    expect(
      await Promise.all([first.exited, second.exited, third.exited]),
    ).toEqual([0, 0, 0]);
    expect(
      await run("medium", "--", ...cli, "heavy", "--", "true").exited,
    ).not.toBe(0);
  } finally {
    writeFileSync(dir + "/release", "");
    await first.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);

test("a session supervisor can reach the foreground command", async () => {
  const dir = mkdtempSync("/tmp/workload-test-");
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        import.meta.dir + "/fixture.ts",
        "heavy",
        "--",
        "sh",
        "-c",
        "ps -o sid= -p $$",
      ],
      { env: { ...process.env, TEST_QUEUE: dir, WORKLOAD_KEEP_SESSION: "1" } },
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
    Bun.spawn([process.execPath, import.meta.dir + "/fixture.ts", ...args], {
      env: { ...process.env, TEST_QUEUE: dir, WORKLOAD_KEEP_SESSION: "0" },
      stderr: "pipe",
    });
  const first = run(
    "heavy",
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
  } finally {
    writeFileSync(dir + "/release", "");
    await first.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);

test("a second medium fills the gap but the heavy head can only be passed once", async () => {
  const dir = mkdtempSync("/tmp/workload-test-");
  const run = (tier: string, command: string) =>
    Bun.spawn(
      [
        process.execPath,
        import.meta.dir + "/fixture.ts",
        tier,
        "--",
        "sh",
        "-c",
        command,
      ],
      {
        env: { ...process.env, TEST_QUEUE: dir, WORKLOAD_KEEP_SESSION: "0" },
        stderr: "pipe",
      },
    );
  const hold = (name: string) =>
    `echo ready; while ! test -e ${dir}/${name}; do sleep 0.05; done`;
  const first = run("medium", hold("release"));
  const children = [first];
  try {
    expect((await first.stdout.getReader().read()).value).toBeDefined();
    const heavy = run("heavy", hold("done"));
    children.push(heavy);
    expect(
      new TextDecoder().decode((await heavy.stderr.getReader().read()).value),
    ).toContain("capacity");
    const second = run("medium", "exit 23");
    children.push(second);
    expect(await second.exited).toBe(23);
    const third = run("medium", `touch ${dir}/third`);
    children.push(third);
    expect(
      new TextDecoder().decode((await third.stderr.getReader().read()).value),
    ).toContain("queue #2");
    writeFileSync(dir + "/release", "");
    expect((await heavy.stdout.getReader().read()).value).toBeDefined();
    expect(existsSync(dir + "/third")).toBe(false);
    writeFileSync(dir + "/done", "");
    expect(await third.exited).toBe(0);
    expect(existsSync(dir + "/third")).toBe(true);
  } finally {
    for (const name of ["release", "done"]) writeFileSync(dir + "/" + name, "");
    await Promise.all(children.map((child) => child.exited));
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
      WORKLOAD_KEEP_SESSION: "0",
      ...env,
    };
    for (const [k, v] of Object.entries(merged)) {
      if (v === undefined) delete merged[k];
    }
    return Bun.spawn(
      [
        process.execPath,
        import.meta.dir + "/fixture.ts",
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
    expect(first!.threadId).toBe("thread-123");
    expect(typeof first!.id).toBe("string");
    expect(first!.tier).toBe("medium");
    expect(typeof first!.agent).toBe("string");
    expect(typeof first!.project).toBe("string");
    expect(first!.command).toBe("sh");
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
