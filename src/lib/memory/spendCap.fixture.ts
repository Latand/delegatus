import fs from "node:fs";
import path from "node:path";

import { memorySpendCapFile } from "./spendCap";

/** The cap as the file an installation already holds would carry it. */
export function setMemorySpendCapForTests(capUsd: number): void {
  const file = memorySpendCapFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, capUsd }) + "\n");
}
