import path from "node:path";
import { createHash } from "node:crypto";
import type { Pipeline } from "@/lib/pipelines/types";
import { statePath } from "@/lib/configDir";

export function materialKey(lane: Pick<Pipeline, "project" | "id" | "createdAt" | "repoDir" | "worktreeDir">,
  file: string, stamp: string, digest: string) {
  return createHash("sha256").update(JSON.stringify([lane.project, lane.id, lane.createdAt,
    lane.repoDir, lane.worktreeDir, file, stamp, digest])).digest("hex");
}

export function materialReceiptPath(key: string) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("invalid material key");
  return statePath("material-captures", key.slice(0, 2), key + ".json");
}

/** A private export names the produced content in its path. This is only
 * a constraint on replay. The full receipt is still mandatory. */
export function exportedDigest(lane: string, file: string) {
  if (!/^(?:[a-f0-9]{8}|[a-f0-9]{16})$/.test(lane)) return;
  const dir = path.dirname(file);
  if (path.dirname(dir) !== statePath("evidence", lane) || !/^render-[0-9a-f-]{36}$/.test(path.basename(dir))) return;
  return /^([a-f0-9]{64})-[0-9]+-/.exec(path.basename(file))?.[1];
}
