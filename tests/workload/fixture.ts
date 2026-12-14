import { existsSync } from "node:fs";
import { main } from "../../lib/workload";
const root = process.env.TEST_QUEUE!;
process.exit(
  await main(root, () => (existsSync(root + "/pause") ? "psi" : "")),
);
