import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import {
  parseCli,
  scopePrefix,
  userManagerAvailable,
} from "../../lib/workload";

test("memory options affect only the scope", () => {
  for (const options of [["--mem", "none"], ["--no-mem-limit"]]) {
    expect(parseCli([...options, "--", "true"])).toMatchObject({
      memory: null,
    });
  }
  expect(scopePrefix("a.scope", null)).not.toContain("-p");
  expect(scopePrefix("a.scope", "4G")).toContain("MemoryMax=4G");
  for (const bad of ["", "0", "-1", "4G --shell"])
    expect(parseCli(["--mem", bad, "--", "true"]).kind).toBe("usage");
});

const integration = test.skipIf(!userManagerAvailable());
const parent = dirname(
  readFileSync("/proc/self/cgroup", "utf8").trim().slice(3),
);
for (const [signal, limit] of [
  ["SIGTERM", 6],
  ["SIGINT", 4],
  [null, 0],
] as const) {
  integration(
    `inherited scope, ${limit} GiB and cleanup on ${signal ?? "exit"}`,
    async () => {
      const dir = mkdtempSync("/tmp/workload-scope-");
      const options = limit === 6 ? [] : ["--mem", limit ? "4G" : "none"];
      const job = Bun.spawn(
        [
          process.execPath,
          import.meta.dir + "/fixture.ts",
          "--",
          ...options,
          "--",
          "sh",
          "-c",
          `
        setsid sleep 60 </dev/null >/dev/null 2>&1 &
        echo $! > "${dir}/pid"
        cat /proc/self/cgroup > "${dir}/group"
        while ! test -f "${dir}/done"; do sleep 0.05; done
      `,
        ],
        {
          env: {
            ...process.env,
            TEST_QUEUE: dir,
            WORKLOAD_STATS_PATH: dir + "/stats",
          },
          stderr: "inherit",
        },
      );
      try {
        for (let i = 0; i < 200 && !Bun.file(dir + "/group").size; i++)
          await Bun.sleep(20);
        const group = readFileSync(dir + "/group", "utf8")
          .trim()
          .slice(3);
        expect(dirname(group)).toBe(parent);
        expect(group).toMatch(/\/workload-[a-f0-9-]+\.scope$/);
        const path = "/sys/fs/cgroup" + group;
        expect(readFileSync(path + "/memory.max", "utf8").trim()).toBe(
          limit ? String(limit * 2 ** 30) : "max",
        );
        const pid = Number(readFileSync(dir + "/pid", "utf8"));
        expect(existsSync("/proc/" + pid)).toBe(true);
        if (signal) job.kill(signal);
        else await Bun.write(dir + "/done", "");
        expect(await job.exited).toBe(
          signal === "SIGTERM" ? 143 : signal ? 130 : 0,
        );
        for (let i = 0; i < 100 && existsSync("/proc/" + pid); i++)
          await Bun.sleep(20);
        expect(existsSync("/proc/" + pid)).toBe(false);
        expect(
          existsSync(path + "/cgroup.procs")
            ? readFileSync(path + "/cgroup.procs", "utf8")
            : "",
        ).toBe("");
      } finally {
        if (job.exitCode === null) job.kill("SIGTERM");
        await job.exited;
        rmSync(dir, { recursive: true, force: true });
      }
    },
    12000,
  );
}

test("an unavailable bus preserves the command environment and exit code", async () => {
  const dir = mkdtempSync("/tmp/workload-fallback-");
  try {
    const result = Bun.spawnSync(
      [
        process.execPath,
        import.meta.dir + "/fixture.ts",
        "--",
        "--",
        "sh",
        "-c",
        'echo "$DBUS_SESSION_BUS_ADDRESS"; exit 42',
      ],
      {
        env: {
          ...process.env,
          TEST_QUEUE: dir,
          WORKLOAD_STATS_PATH: dir + "/stats",
          XDG_RUNTIME_DIR: dir,
          DBUS_SESSION_BUS_ADDRESS: "unix:path=" + dir + "/missing",
        },
      },
    );
    expect(result.exitCode).toBe(42);
    expect(result.stdout.toString().trim()).toBe(
      "unix:path=" + dir + "/missing",
    );
    expect(result.stderr.toString()).toContain("without a scope");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
