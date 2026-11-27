/** Cleaner authority is snapshotted for a pass and rechecked before every slice. */
export function diskCleanerMode(env: Readonly<Record<string, string | undefined>>): "on" | "dry-run" | null {
  if (env.LLV_CLEANER === "off") return null;
  if (env.LLV_CLEANER === "dry-run") return "dry-run";
  const value = env.LLV_TEMP_SWEEP?.trim().toLowerCase();
  if (["0", "off", "false"].includes(value ?? "")) return null;
  return !value || ["1", "on", "true"].includes(value) ? "on" : "dry-run";
}
