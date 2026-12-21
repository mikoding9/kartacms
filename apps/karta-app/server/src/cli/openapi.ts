/** `pnpm openapi`: writes the committed copies of the /api and /pub documents (D-109). */
import { writeFileSync } from "node:fs";
import { SNAPSHOT_DIR, SNAPSHOTS, snapshotText } from "../openapi/snapshot.js";

for (const { file, group } of SNAPSHOTS) {
  writeFileSync(new URL(file, SNAPSHOT_DIR), snapshotText(group));
  console.log(`wrote openapi/${file}`);
}
