import fs from "node:fs";
import { statePath } from "@/lib/configDir";
import { canonicalProject } from "@/lib/projects/aliases";
import { projectIdentityFromRemote } from "@/lib/projects/identity";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { withFileTransactionSync } from "@/lib/state/fileTransaction";
import metadata from "../../../package.json";
import { readMemoryRollout, ROLLOUT_FILE } from "./rollout";
import { memorySource } from "./source";
import { preferences } from "@/lib/telemetry/store";

/** Receiving public release text does not depend on install-ping consent. */
export function swarmRulesEnabled(): boolean {
  try { return roleMemoryEnabled() && preferences().swarmRules; }
  catch { return false; }
}

/** The operator opted this repository in; every other project starts closed. */
const ownProject = projectIdentityFromRemote(metadata.repository.url.replace(/^git\+/, ""), "/")?.project;
function settings(): Record<string, boolean> {
  try { const value = JSON.parse(fs.readFileSync(statePath("shared-memory-settings.json"), "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("shape");
    if (Object.values(value).some(v => typeof v !== "boolean")) throw Error("shape");
    return value;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
}
export function sharedMemoryEnabled(project: string): boolean {
  try { const key = canonicalProject(project); return settings()[key] ?? (Boolean(ownProject) && key === canonicalProject(ownProject!)); }
  catch { return false; }
}
/** Read and written under the file's lock, which an install transfer holds
    while it writes the same file, so neither loses the other's value. */
export function setSharedMemoryEnabled(project: string, enabled: boolean) {
  const file = statePath("shared-memory-settings.json");
  withFileTransactionSync(file, "shared memory settings are busy", () => writeJsonDurably(file, { ...settings(), [canonicalProject(project)]: enabled }));
}

/** The text-free role selector remains durable while the engines are selected,
    so a later Delegatus launch can resume with the current rules. */
export function roleMemorySelectorEnabled(): boolean {
  return process.env.LLV_ROLE_MEMORY?.trim().toLowerCase() !== "off";
}

/** Installation choice and the emergency override stop requests and delivery
    together. Existing stores and launch selectors are retained. */
export function roleMemoryEnabled(): boolean {
  return roleMemorySelectorEnabled() && memorySource().choice !== "engines";
}

const logOwner = globalThis as typeof globalThis & { __llvRoleRollout?: { file: string; signature: string } };

/** Private machine controls are read again on the next launch or write.
 * Log only the resolved policy. Never include a path or the input text. */
export function roleMemoryRollout() {
  const file = statePath(ROLLOUT_FILE);
  const current = readMemoryRollout(file);
  const signature = JSON.stringify(current);
  const previous = logOwner.__llvRoleRollout;
  if (previous?.file !== file || previous.signature !== signature) {
    logOwner.__llvRoleRollout = { file, signature };
    // A fresh process using normal defaults has no change to report.
    // Removal of an observed settings file is a change and stays visible.
    if (current.source === "missing" && previous?.file !== file) return current;
    console.warn(`[role-memory] rollout ${current.source} settings: temporary writes ${current.blockTemporary ? "paused" : "enabled"}, selection ${current.legacySelection ? "local BM25" : "all active"}`);
  }
  return current;
}
