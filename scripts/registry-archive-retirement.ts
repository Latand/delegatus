import "@/lib/state/owner/tool";
import { Database } from "bun:sqlite";
import { statePath } from "@/lib/configDir";
import { databaseFileIdentity } from "@/lib/state/currentDatabase";
import { defaultRegistrySqliteFilename, resolveRegistryBackend } from "@/lib/agent/registryBackendIdentity";
import { archiveRetirementReport, publishRetirement } from "@/lib/agent/registryArchiveRetirement";

export function registryArchiveRetirement(args: string[]) {
  const approve = args.length === 2 && args[0] === "--approve" ? args[1] : null;
  const revoke = args.length === 1 && args[0] === "--revoke";
  if (!approve && !revoke && !(args.length === 1 && args[0] === "--dry-run")) {
    throw new Error("usage: registry-archive-retirement.ts --dry-run | --approve <report-sha256> | --revoke");
  }
  const json = statePath("agent-registry.json");
  const backend = resolveRegistryBackend(json);
  if (backend.mode !== "sqlite") throw new Error("registry archive retirement requires the SQLite backend");
  if (backend.pendingJsonImport) throw new Error("registry import is pending; wait for the serving writer to publish SQLite");
  const filename = backend.sqliteFilename ?? defaultRegistrySqliteFilename(json);
  const identity = databaseFileIdentity(filename);
  if (identity === null) throw new Error("registry SQLite file is unavailable");
  const db = new Database(filename,approve || revoke ? { readwrite: true,create: false } : { readonly: true });
  try {
    // The serving writers share this file. Approval stages its list in many
    // short transactions, and each must wait for its turn at the writer lock.
    db.run("PRAGMA busy_timeout = 5000");
    if (databaseFileIdentity(filename) !== identity) throw new Error("registry changed files; request a fresh dry run");
    const report = approve || revoke
      ? publishRetirement(db,approve,Date.now(),undefined,identity)
      : archiveRetirementReport(db,identity);
    if (databaseFileIdentity(filename) !== identity) throw new Error("registry changed files; request a fresh dry run");
    if (revoke) return { revoked: true,approved: false };
    return { ...report, activeDigest: approve ?? report?.activeDigest, approved: Boolean(approve), productionDeletion: approve ? "Enabled for listed category A versions only through the reaper after the grace period" : "Dry run does not enable or disable retirement; activeDigest names the approval in force, null when there is none" };
  } finally { db.close(); }
}

if (import.meta.main) {
  try { console.log(JSON.stringify(registryArchiveRetirement(process.argv.slice(2)),null,2)); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
