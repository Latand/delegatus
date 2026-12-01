import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { dirname } from "node:path";

import { statePath } from "@/lib/configDir";
import { withFileTransactionAsync } from "@/lib/state/fileTransaction";

type VerifiedRequirements = { revision: number; contexts: string[] };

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
    || value.contexts.some(name => typeof name !== "string" || !name)) {
    throw new Error("Invalid recorded GitHub branch requirements");
  }
  return value;
}

/** A complete observation replaces the previous one, including an empty set.
 * The revision from before the forge calls fences concurrent observations. */
export async function recordBranchRequirements(file: string, revision: number, contexts: string[]): Promise<void> {
  await withFileTransactionAsync(file, "GitHub branch requirements are busy", async () => {
    const previous = await readBranchRequirements(file);
    if ((previous?.revision ?? 0) !== revision) throw new Error("GitHub branch requirements changed during their read");
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const handle = await fs.open(temporary, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify({ revision: revision + 1, contexts } satisfies VerifiedRequirements));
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
