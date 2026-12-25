import fs from "node:fs";
import path from "node:path";

import {
  openResumeSetupRegistry, readResumeSetupApproval, repairAttestedResumeSetup, ResumeSetupRefused, sha256,
} from "@/lib/agent/ownerAttestedResumeRepair";
import { registryBackendDescriptorPath, resolveRegistryBackend } from "@/lib/agent/registryBackendIdentity";
import { processIdentityStatus, systemBootEpoch, type ProcessIdentity } from "@/lib/processIdentity";
import { activeDrain } from "@/lib/selfUpdate/drain";
import { launcherControlFile, readLauncherRecord } from "@/lib/selfUpdate/launcher";
import { databaseFileIdentity } from "@/lib/state/currentDatabase";
import { readHotStateAuthority, readHotStateReleaseTarget, withHotStateAuthorityAttempt } from "@/lib/state/hotStateAuthority";
import { isOperatorOwnedDirectory } from "@/lib/stateOwnership";

function privateDirectory(filename: string): string {
  if (!path.isAbsolute(filename) || fs.realpathSync(filename) !== filename) throw new ResumeSetupRefused("canonical directory required");
  const stat = fs.lstatSync(filename);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
    throw new ResumeSetupRefused("operator-owned private directory required");
  return filename;
}

function privateFile(filename: string, limit = Infinity): Buffer {
  if (!path.isAbsolute(filename) || fs.realpathSync(filename) !== filename) throw new ResumeSetupRefused("canonical file required");
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > limit)
      throw new ResumeSetupRefused("operator-owned private file required");
    // Large database files only need the descriptor inspection.
    if (limit === Infinity) return Buffer.alloc(0);
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    for (let count = 0; length < bytes.length; length += count) {
      count = fs.readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
    }
    if (length > limit) throw new ResumeSetupRefused("private file exceeds its bound");
    return bytes.subarray(0, length);
  } finally { fs.closeSync(fd); }
}

const requireAbsent = (filename: string) => {
  if (fs.lstatSync(filename, { throwIfNoEntry: false })) throw new ResumeSetupRefused("competing checkout custody");
};

function main(): void {
  const [mode, input, approvedDigest, backupDir, lockDescriptor, extra] = process.argv.slice(2);
  const applying = mode === "apply" || mode === "check-apply";
  const checkOnly = mode === "check-apply";
  if (process.platform !== "linux" || (applying && !process.getuid?.()) || !["inspect-copy", "copy", "apply", "check-apply"].includes(mode ?? "")
    || !process.env.LLV_STATE_DIR || !input || extra || applying !== Boolean(lockDescriptor))
    throw new ResumeSetupRefused("explicit checkout maintenance mode and state required");
  const state = privateDirectory(process.env.LLV_STATE_DIR);
  const legacy = path.join(state, "agent-registry.json");
  const descriptor = registryBackendDescriptorPath(legacy);
  const backendAtOpen = privateFile(descriptor, 4096);
  const backend = resolveRegistryBackend(legacy, {});
  const filename = backend.sqliteFilename;
  if (backend.source !== "descriptor" || backend.mode !== "sqlite" || backend.pendingJsonImport || !filename)
    throw new ResumeSetupRefused("initialized SQLite registry authority required");
  privateFile(filename);
  if (!applying) {
    if (isOperatorOwnedDirectory(state)) throw new ResumeSetupRefused("copy must be outside operator state");
    requireAbsent(path.join(state, "self-update"));
  }
  if (mode === "inspect-copy") {
    if (!approvedDigest || !/^[0-9a-f]{16}$/.test(approvedDigest) || backupDir || !/^[0-9a-f-]{36}$/.test(input))
      throw new ResumeSetupRefused("one full launch id and install id required");
    const journal = path.join(state, `runtime-events-${approvedDigest}.sqlite`);
    privateFile(journal);
    const store = openResumeSetupRegistry(filename);
    try {
      const raw = store.resumeSetupRow(input);
      if (!raw) throw new ResumeSetupRefused("launch unavailable");
      const { state: receiptState, conversationId, ownerAttestedResumeSettlement } = JSON.parse(raw);
      console.log(JSON.stringify({ stateIdentity: databaseFileIdentity(state), registryIdentity: databaseFileIdentity(filename),
        journalIdentity: databaseFileIdentity(journal), expectedRowSha256: sha256(raw), conversationId, receiptState,
        settlementType: ownerAttestedResumeSettlement?.type ?? null }));
    } finally { store.close(); }
    return;
  }
  if (!approvedDigest || !backupDir) throw new ResumeSetupRefused("approval digest and private backup directory required");
  const approval = readResumeSetupApproval(privateFile(input, 16 * 1024), approvedDigest);
  if (approval.mode !== (checkOnly ? "apply" : mode)) throw new ResumeSetupRefused("approval mode mismatch");
  if (applying) {
    const descriptor = Number(lockDescriptor);
    const lockPath = path.join(state, "deploy-verdicts", `lock-${approval.installId}`);
    if (!Number.isSafeInteger(descriptor) || descriptor < 3 || descriptor > 1024
      || databaseFileIdentity(`/proc/self/fd/${descriptor}`) !== databaseFileIdentity(lockPath)
      || !/^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+/m.test(fs.readFileSync(`/proc/self/fdinfo/${descriptor}`, "utf8")))
      throw new ResumeSetupRefused("checkout installation lock required");
  }
  const backups = privateDirectory(backupDir);
  const journal = path.join(state, `runtime-events-${approval.installId}.sqlite`);
  privateFile(journal);
  const update = path.join(state, "self-update");
  const pointer = path.join(update, `release-${approval.installId}.json`);
  const request = path.join(update, `request-${approval.installId}.json`);
  const launcher = launcherControlFile(request, "launcher");
  const hotAuthority = applying ? readHotStateAuthority(state) : null;
  const hotReleaseTarget = applying ? readHotStateReleaseTarget(state) : null;
  const checkoutInstall = applying && hotAuthority === null && hotReleaseTarget === null;
  const verifyAuthority = (owner: ProcessIdentity) => {
    if (!privateFile(descriptor, 4096).equals(backendAtOpen)) throw new ResumeSetupRefused("registry backend authority changed");
    if (!applying) {
      requireAbsent(update);
      return;
    }
    requireAbsent(request);
    requireAbsent(launcherControlFile(request, "trial"));
    if (activeDrain(path.join(update, "auto-drain.json"))) throw new ResumeSetupRefused("deployment drain owns checkout custody");
    const record = readLauncherRecord(launcher);
    const pointerBytes = privateFile(pointer, 16 * 1024);
    if (sha256(pointerBytes) !== process.env.LLV_RESUME_REPAIR_POINTER_DIGEST)
      throw new ResumeSetupRefused("checkout release pointer changed");
    const release = JSON.parse(pointerBytes.toString("utf8"));
    const authority = readHotStateAuthority(state);
    const releaseTarget = readHotStateReleaseTarget(state);
    const checkoutInstallUnchanged = checkoutInstall && authority === null && releaseTarget === null;
    const publishedHotAuthority = !checkoutInstall && hotAuthority !== null && hotReleaseTarget !== null
      && authority?.mode === "sqlite"
      && authority.releaseRevision === approval.baselineSha && Boolean(authority.releaseReadyAt)
      && releaseTarget?.revision === approval.baselineSha
      && authority.epoch === hotAuthority.epoch
      && releaseTarget.revision === hotReleaseTarget.revision;
    const epoch = systemBootEpoch();
    if (!record?.checkout || record.releasePointer !== pointer || record.requestFile !== request
      || release.sha !== approval.baselineSha || (!checkoutInstallUnchanged && !publishedHotAuthority)
      || !epoch || record.web.state !== "healthy" || record.runtimeHost.state !== "healthy"
      || record.web.pid !== owner?.pid || `${owner.pid}:${record.web.startIdentity}` !== owner.startIdentity
      || owner.bootEpoch !== epoch || processIdentityStatus(owner) !== "alive"
      || [record.launcher, record.runtimeHost].some(entry => entry.pid === null || !entry.startIdentity
        || processIdentityStatus({ pid: entry.pid, startIdentity: `${entry.pid}:${entry.startIdentity}`, bootEpoch: epoch }) !== "alive"))
      throw new ResumeSetupRefused("serving checkout authority changed");
  };
  if (checkOnly) {
    if (databaseFileIdentity(state) !== approval.stateIdentity
      || databaseFileIdentity(filename) !== approval.registryIdentity
      || databaseFileIdentity(journal) !== approval.journalIdentity)
      throw new ResumeSetupRefused("approved maintenance store identity changed");
    const reader = openResumeSetupRegistry(filename);
    try {
      const raw = reader.resumeSetupRow(approval.launchId);
      const row = raw ? JSON.parse(raw) as { launchId?: string; conversationId?: string; state?: string; admissionOwner?: ProcessIdentity } : null;
      if (!raw || sha256(raw) !== approval.expectedRowSha256 || row?.launchId !== approval.launchId
        || row.conversationId !== approval.conversationId || row.state !== "starting" || !row.admissionOwner)
        throw new ResumeSetupRefused("approved receipt revision changed");
      verifyAuthority(row.admissionOwner);
      console.log(JSON.stringify({ outcome: "checked", mode: "apply",
        authority: checkoutInstall ? "checkout-install" : "published-hot-state" }));
      return;
    } finally { reader.close(); }
  }
  const result = repairAttestedResumeSetup({ state, filename, journalFile: journal, backupDirectory: backups,
    approval, approvalSha256: approvedDigest, assertAuthority: verifyAuthority,
    withAuthority: run => applying && (hotAuthority !== null || hotReleaseTarget !== null)
      ? withHotStateAuthorityAttempt(state, run) : run() });
  console.log(JSON.stringify({ outcome: result.outcome, type: result.receipt.type,
    settledAt: result.receipt.settledAt, registryRevision: result.receipt.registryRevision,
    backupSha256: result.receipt.backup.sha256 }));
}

const maintenanceCodes = new Set(["ENOENT", "EACCES", "EPERM", "EBUSY", "EAGAIN", "ENOSPC", "EROFS", "EIO",
  "SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_READONLY", "SQLITE_CANTOPEN", "SQLITE_CORRUPT", "SQLITE_IOERR", "SQLITE_FULL"]);

export function maintenanceFailure(error: unknown): string {
  if (error instanceof ResumeSetupRefused) return error.message;
  if (error instanceof Error) {
    const code = "code" in error ? error.code : undefined;
    if (typeof code === "string" && maintenanceCodes.has(code)) return code;
    if (error.message === "agent registry writer busy") return "agent registry writer busy";
  }
  return "checkout resume maintenance refused";
}

if (import.meta.main) {
  try { main(); }
  catch (error) {
    console.error(maintenanceFailure(error));
    process.exitCode = 1;
  }
}
