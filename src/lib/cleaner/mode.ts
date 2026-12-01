import { operatorDiskCleanerEnabled } from "@/lib/operator/settings";

type Env = Readonly<Record<string, string | undefined>>;

/** What the service environment forces on the cleaner over the operator's
 * switch, and the variable that does it. */
export type DiskCleanerOverride = { mode: "off" | "dry-run"; variable: "LLV_CLEANER" | "LLV_TEMP_SWEEP" };

/** `LLV_CLEANER` speaks first. Without it, the temp sweep's mode lowers the
 * cleaner too: it shares that sweep's removal machinery. */
export function diskCleanerEnvironment(env: Env): DiskCleanerOverride | null {
  if (env.LLV_CLEANER === "off" || env.LLV_CLEANER === "dry-run") return { mode: env.LLV_CLEANER, variable: "LLV_CLEANER" };
  const sweep = env.LLV_TEMP_SWEEP?.trim().toLowerCase();
  if (!sweep || ["1", "on", "true"].includes(sweep)) return null;
  return { mode: ["0", "off", "false"].includes(sweep) ? "off" : "dry-run", variable: "LLV_TEMP_SWEEP" };
}

/** The same facts as the System panel words them: the environment's `off` is
 * told apart from the operator's switch. */
export function cleanerPanelState(env: Env, enabled: boolean): "on" | "dry-run" | "off" | "forced-off" {
  return diskCleanerEnvironment(env)?.mode === "off" ? "forced-off" : diskCleanerMode(env, enabled) ?? "off";
}

/** Cleaner authority is snapshotted for a pass and rechecked before every slice.
 * The environment can only lower it: an override to `off` beats the switch. */
export function diskCleanerMode(env: Env, enabled: boolean = operatorDiskCleanerEnabled()): "on" | "dry-run" | null {
  const forced = diskCleanerEnvironment(env)?.mode;
  if (forced === "off" || !enabled) return null;
  return forced ?? "on";
}
