import { existsSync, readFileSync } from "node:fs";
import { main } from "../../lib/workload";
const root = process.env.TEST_QUEUE!;
process.exit(
  await main(root, () => {
    const memAvailFile = root + "/mem-available-bytes";
    const memAvailableBytes = existsSync(memAvailFile)
      ? Number(readFileSync(memAvailFile, "utf8").trim())
      : undefined;
    return {
      memory: existsSync(root + "/pause") ? "psi" : "",
      cpu: existsSync(root + "/pause-cpu") ? "cpu-load" : "",
      memAvailableBytes,
    };
  }),
);
