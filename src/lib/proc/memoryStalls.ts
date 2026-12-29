import { readFile } from "node:fs/promises";

/** The System panel samples Linux PSI alongside each poll. Use the same
    ten-second stall thresholds as sweepWalkAdmission. A quiet kernel reports
    false. Only a missing or unreadable sample calls for a RAM fallback. */
export async function readMemoryStalls(
  platform = process.platform,
  read = () => readFile("/proc/pressure/memory", { encoding: "utf8", signal: AbortSignal.timeout(250) }),
): Promise<boolean | undefined> {
  if (platform !== "linux") return undefined;
  try {
    const text = await read();
    const some = Number(/^some\s+avg10=(\d+(?:\.\d+)?)(?=\s|$)/m.exec(text)?.[1]);
    const full = Number(/^full\s+avg10=(\d+(?:\.\d+)?)(?=\s|$)/m.exec(text)?.[1]);
    if (full >= 5 && full <= 100) return true;
    return some >= 0 && some <= 100 ? some >= 10 : undefined;
  } catch {
    return undefined;
  }
}
