import { createHash } from "node:crypto";

export function deliveryFixtureHash(registry: unknown, journal: unknown, script: readonly unknown[]) {
  // Object insertion order is incidental. Arrays preserve admission and event order.
  const canonical = JSON.stringify([registry, journal, script], (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const row = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key]]));
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/** Paths in the paging seed are rooted in the child process's private directory. */
export function retirementFixtureHash(seed: unknown, directory: string, driver: string, scenario: string) {
  const normalized = JSON.parse(JSON.stringify(seed, (_key, value: unknown) =>
    typeof value === "string" && (value === directory || value.startsWith(directory + "/"))
      ? "fixture-root" + value.slice(directory.length) : value));
  return deliveryFixtureHash(normalized, null, [scenario, driver]);
}

export function requirePairedFixture(base: string, head: string) {
  if (!/^[a-f0-9]{64}$/.test(base) || base !== head) throw new Error("paired delivery workloads differ");
}

if (import.meta.main) {
  const [base, head] = await Promise.all(process.argv.slice(2).map(file => Bun.file(file).json()));
  requirePairedFixture(base.fixtureHash, head.fixtureHash);
  if (base.errors.length || head.errors.length) throw new Error("delivery trial reported errors");
}
