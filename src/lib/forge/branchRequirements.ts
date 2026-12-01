import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { dirname } from "node:path";

import { statePath } from "@/lib/configDir";
import { withFileTransactionAsync } from "@/lib/state/fileTransaction";
import type { ReadCheck } from "./checkRollup";

export type CheckRequirement = string | { context: string; appId: number };
type VerifiedRequirements = { revision: number; contexts: CheckRequirement[]; version?: 2 };

export const requirementName = (requirement: CheckRequirement) => typeof requirement === "string" ? requirement : requirement.context;
export const requirementLabel = (requirement: CheckRequirement) => typeof requirement === "string"
  ? requirement : `${requirement.context} (GitHub App ${requirement.appId})`;
export const matchesRequirement = (check: ReadCheck, requirement: CheckRequirement) => check.name === requirementName(requirement)
  && (typeof requirement === "string" || check.appId === requirement.appId);
export const publisherUnknown = (check: ReadCheck, requirement: CheckRequirement) => typeof requirement !== "string"
  && check.name === requirement.context && check.appId == null;

export function combineRequirements(...sets: CheckRequirement[][]): CheckRequirement[] {
  const entries = sets.flat();
  const pinnedNames = new Set(entries.filter(requirement => typeof requirement !== "string").map(requirementName));
  const byKey = new Map<string, CheckRequirement>();
  for (const requirement of entries) {
    // A name-only declaration cannot relax an App restriction on that name.
    if (typeof requirement === "string" && pinnedNames.has(requirement)) continue;
    byKey.set(JSON.stringify(requirement), requirement);
  }
  return [...byKey.values()];
}

function isCheckRequirement(value: unknown): value is CheckRequirement {
  if (typeof value === "string") return value.length > 0;
  const row = value as { context?: unknown; appId?: unknown } | null;
  return !!row && typeof row.context === "string" && row.context.length > 0
    && typeof row.appId === "number" && Number.isSafeInteger(row.appId) && row.appId > 0;
}

export function branchRequirementsFile(repository: string, base: string): string {
  const key = createHash("sha256").update(JSON.stringify([repository.toLowerCase(), base])).digest("hex");
  return statePath("forge-branch-requirements", `${key}.json`);
}

export async function readBranchRequirements(file: string): Promise<VerifiedRequirements | null> {
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const value = JSON.parse(raw) as VerifiedRequirements | null;
  if (!value || !Number.isSafeInteger(value.revision) || value.revision < 1 || !Array.isArray(value.contexts)
    || (value.version !== undefined && value.version !== 2)
    || value.contexts.some(requirement => !isCheckRequirement(requirement) || (value.version === undefined && typeof requirement !== "string"))) {
    throw new Error("Invalid recorded GitHub branch requirements");
  }
  return value;
}

/** A complete observation replaces the previous one, including an empty set.
 * The revision from before the forge calls fences concurrent observations. */
export async function recordBranchRequirements(file: string, revision: number, contexts: CheckRequirement[]): Promise<void> {
  await withFileTransactionAsync(file, "GitHub branch requirements are busy", async () => {
    const previous = await readBranchRequirements(file);
    if ((previous?.revision ?? 0) !== revision) throw new Error("GitHub branch requirements changed during their read");
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const handle = await fs.open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify({ version: 2, revision: revision + 1, contexts } satisfies VerifiedRequirements));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(temporary, file);
      if (process.platform !== "win32") {
        const directory = await fs.open(dirname(file), "r");
        try { await directory.sync(); } finally { await directory.close(); }
      }
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }, { waitMs: 5_000 });
}
