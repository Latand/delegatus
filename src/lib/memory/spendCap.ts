import fs from "node:fs";

import { statePath } from "@/lib/configDir";

/*
 * Memory's monthly provider spend cap. «Asks you» shared it and set it; that
 * switch is gone, and its file keeps the value (`capUsd` in
 * `asks-you-settings.json`), so an installation keeps the cap it chose and an
 * install transfer still carries it. Nothing reads the file's old `enabled`.
 * Absent or malformed reads as USD 1.
 */

export const DEFAULT_MEMORY_MONTHLY_CAP_USD = 1;
const MAX_MEMORY_MONTHLY_CAP_USD = 50;

export function memorySpendCapFile(): string {
  return statePath("asks-you-settings.json");
}

export function readMemorySpendCapUsd(file = memorySpendCapFile()): number {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { schemaVersion?: unknown; capUsd?: unknown } | null;
    const cap = raw?.schemaVersion === 1 ? raw.capUsd : undefined;
    if (typeof cap === "number" && Number.isFinite(cap) && cap >= 0 && cap <= MAX_MEMORY_MONTHLY_CAP_USD) return cap;
  } catch {
    // the default
  }
  return DEFAULT_MEMORY_MONTHLY_CAP_USD;
}
