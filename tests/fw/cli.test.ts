import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { escaped } from "../../lib/fw";

test("Chrome and Chromium desktop scopes are flagged separately from local units", () => {
  expect(escaped("app-com.google.Chrome-123.scope")).toBe(true);
  expect(escaped("app-org.chromium.Chromium-123.scope")).toBe(true);
  expect(escaped("local-chromium-123.scope")).toBe(false);
  expect(escaped("app-com.google.Chrome-123.service")).toBe(false);
});

test("guide reads the tracked docs and rejects arbitrary paths", () => {
  const root = import.meta.dir + "/../..";
  for (const [topic, file] of [
    ["workload", "workload.md"],
    ["catches", "fw-catches.md"],
  ]) {
    const r = Bun.spawnSync([root + "/bin/fw", "guide", topic!]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toBe(
      readFileSync(root + "/docs/" + file, "utf8"),
    );
  }
  expect(
    Bun.spawnSync([root + "/bin/fw", "guide", "../file.nix"]).exitCode,
  ).toBe(2);
});
