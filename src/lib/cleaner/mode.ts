import { operatorDiskCleanerEnabled } from "@/lib/operator/settings";

type Env = Readonly<Record<string, string | undefined>>;

/** What the service environment forces on the cleaner, over the operator's switch. */
export function diskCleanerEnvironment(env: Env): "off" | "dry-run" | null {
  return env.LLV_CLEANER === "off" ? "off" : env.LLV_CLEANER === "dry-run" ? "dry-run" : null;
}

/** Cleaner authority is snapshotted for a pass and rechecked before every slice.
 * The environment can only lower it: `LLV_CLEANER=off` beats the switch. */
export function diskCleanerMode(env: Env, enabled: boolean = operatorDiskCleanerEnabled()): "on" | "dry-run" | null {
  if (diskCleanerEnvironment(env) === "off" || !enabled) return null;
  if (env.LLV_CLEANER === "dry-run") return "dry-run";
  const value = env.LLV_TEMP_SWEEP?.trim().toLowerCase();
  if (["0", "off", "false"].includes(value ?? "")) return null;
  return !value || ["1", "on", "true"].includes(value) ? "on" : "dry-run";
}
