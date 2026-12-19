import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { processIdentityStatus, systemBootEpoch, type ProcessIdentity } from "@/lib/processIdentity";
import { procBackend } from "@/lib/proc";
import { STRUCTURED_SPAWN_DURABLE_SETUP_TIMEOUT_MS } from "@/lib/runtime/admissionBudget";
import type { RuntimeSession } from "@/lib/runtime/contracts";
import { databaseFileIdentity, openCurrentDatabase } from "@/lib/state/currentDatabase";
import { fsyncPath } from "@/lib/state/durableJson";
import { assertStateMutationAllowed } from "@/lib/state/stateMutationBarrier";
import type { HandoffWriterWork } from "@/runtime-host/handoffWriterWork";
import { normalizeRegistry, type SpawnReceipt } from "./registry";
import { SqliteAgentRegistryStore } from "./sqliteRegistryStore";

/** Fixed, value-free refusal reasons suitable for the maintenance CLI. */
export class ResumeSetupRefused extends Error {}

export interface ResumeSetupApproval {
  version: 1;
  mode: "apply" | "copy";
  installId: string;
  baselineSha: string;
  targetSha: string;
  stateIdentity: string;
  registryIdentity: string;
  journalIdentity: string;
  launchId: string;
  conversationId: string;
  expectedRowSha256: string;
  evidence: {
    type: "owner-attestation";
    approvalRef: string;
    observationRef: string;
    observationSha256: string;
    observedAt: string;
    bootEpoch: string;
    inputPreservationSha256: string;
  };
}

export interface OwnerAttestedResumeSettlement {
  type: "owner-attestation";
  version: 1;
  approvalSha256: string;
  approval: ResumeSetupApproval;
  settledAt: string;
  registryRevision: number;
  backup: { name: string; sha256: string };
  originalAdmissionOwner: ProcessIdentity;
  originalHostSetup: NonNullable<SpawnReceipt["hostSetup"]>;
}

export const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const digest = /^[0-9a-f]{64}$/;
const commitSha = /^[0-9a-f]{40}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const fileIdentity = /^\d+:\d+$/;
const reference = /^[A-Za-z0-9_.:-]{1,160}$/;

/** The authenticated local operator supplies the independently approved
 * digest. The file is a binding to the private evidence, without its content.
 */
export function readResumeSetupApproval(raw: Buffer, approvedSha256: string): ResumeSetupApproval {
  if (!digest.test(approvedSha256) || approvedSha256 !== sha256(raw))
    throw new ResumeSetupRefused("approval digest mismatch");
  const approval = JSON.parse(raw.toString("utf8")) as ResumeSetupApproval;
  const evidence = approval?.evidence;
  if (approval?.version !== 1 || !["apply", "copy"].includes(approval.mode)
    || !/^[0-9a-f]{16}$/.test(approval.installId) || !commitSha.test(approval.baselineSha)
    || !commitSha.test(approval.targetSha) || approval.baselineSha === approval.targetSha
    || !fileIdentity.test(approval.stateIdentity) || !fileIdentity.test(approval.registryIdentity)
    || !fileIdentity.test(approval.journalIdentity)
    || !uuid.test(approval.launchId) || !approval.conversationId?.startsWith("conversation_")
    || !uuid.test(approval.conversationId.slice("conversation_".length)) || !digest.test(approval.expectedRowSha256)
    || evidence?.type !== "owner-attestation" || !reference.test(evidence.approvalRef)
    || !reference.test(evidence.observationRef) || !digest.test(evidence.observationSha256)
    || !digest.test(evidence.inputPreservationSha256) || typeof evidence.bootEpoch !== "string"
    || typeof evidence.observedAt !== "string" || !Number.isFinite(Date.parse(evidence.observedAt)))
    throw new ResumeSetupRefused("invalid single-launch approval");
  // Persist the defined fields only. An approval may never carry input or
  // arbitrary metadata into the registry.
  return {
    version: 1, mode: approval.mode, installId: approval.installId, baselineSha: approval.baselineSha,
    targetSha: approval.targetSha, stateIdentity: approval.stateIdentity, registryIdentity: approval.registryIdentity,
    journalIdentity: approval.journalIdentity,
    launchId: approval.launchId, conversationId: approval.conversationId, expectedRowSha256: approval.expectedRowSha256,
    evidence: {
      type: evidence.type, approvalRef: evidence.approvalRef, observationRef: evidence.observationRef,
      observationSha256: evidence.observationSha256, observedAt: evidence.observedAt,
      bootEpoch: evidence.bootEpoch, inputPreservationSha256: evidence.inputPreservationSha256,
    },
  };
}

export function openResumeSetupRegistry(filename: string, writer = false): SqliteAgentRegistryStore {
  return new SqliteAgentRegistryStore(filename, {
    readOnly: !writer, existingWriter: writer, normalize: normalizeRegistry,
    initialSnapshot: () => { throw new ResumeSetupRefused("registry import is unavailable during maintenance"); },
  });
}

type ResumeSetupRow = SpawnReceipt & { ownerAttestedResumeSettlement?: OwnerAttestedResumeSettlement };

function readRow(raw: string | null, approval: ResumeSetupApproval): ResumeSetupRow {
  const row = raw === null ? null : JSON.parse(raw) as ResumeSetupRow;
  if (!row || row.launchId !== approval.launchId || row.conversationId !== approval.conversationId
    || row.transport !== "structured" || row.purpose !== "resume-successor")
    throw new ResumeSetupRefused("resume successor identity mismatch");
  return row;
}

function verifyPending(row: ResumeSetupRow, raw: string, approval: ResumeSetupApproval, now: number): void {
  if (sha256(raw) !== approval.expectedRowSha256) throw new ResumeSetupRefused("approved receipt revision changed");
  const setup = row.hostSetup;
  const owner = row.admissionOwner;
  const startedAt = typeof row.hostSetupStartedAt === "string" ? Date.parse(row.hostSetupStartedAt) : NaN;
  const observedAt = Date.parse(approval.evidence.observedAt);
  // The resume reservation can carry its source transcript before staging
  // publishes a host. A different path belongs to another publication.
  if (row.state !== "starting" || row.key || row.pane || row.verifiedHost || row.completionMode
    || row.artifactLifecycle !== "pending" || !row.resumeSourcePath
    || (row.artifactPath != null && row.artifactPath !== row.resumeSourcePath)
    || row.queuedPinnedSpawn || row.pendingSpawnCapability
    || row.operatorLaunchWake || !setup || setup.phase !== "executing" || setup.execPermitGranted !== true
    || setup.cleanupTreeUnverified !== true || setup.cleanupConfirmed || setup.adoptionClaimEpoch !== undefined
    || !owner?.startIdentity || owner.bootEpoch !== approval.evidence.bootEpoch
    || !Number.isFinite(startedAt) || observedAt < startedAt + STRUCTURED_SPAWN_DURABLE_SETUP_TIMEOUT_MS || observedAt > now)
    throw new ResumeSetupRefused("receipt is outside the stale unstaged resume scope");
  const roots = setup.processes;
  if (!Array.isArray(roots) || roots.length === 0 || roots.length > 32
    || (setup.cleanupSurvivors?.length ?? 0) > 32 || (setup.cleanupUnresolvedPids?.length ?? 0) > 32
    || approval.evidence.bootEpoch !== systemBootEpoch()
    || [...roots, ...setup.cleanupSurvivors ?? []].some(process => !process.startIdentity
      || process.bootEpoch !== approval.evidence.bootEpoch || processIdentityStatus(process) !== "dead")
    || setup.cleanupUnresolvedPids?.some(pid => !Number.isSafeInteger(pid) || pid <= 0 || procBackend.pidAlive(pid)))
    throw new ResumeSetupRefused("setup process identity is live or unverified");
}

function verifyRuntimeInput(journal: Database, row: ResumeSetupRow): void {
  const launch = row.launchId;
  const conversation = row.conversationId;
  if (journal.query(`SELECT 1 FROM operations
      WHERE operation_id IN (?1, ?2) AND COALESCE(json_extract(receipt_json,'$.status'),'') NOT IN ('failed','rejected')
      UNION ALL SELECT 1 FROM operations WHERE conversation_id=?3
        AND COALESCE(json_extract(receipt_json,'$.status'),'') IN ('','pending','queued','delivering','applying','uncertain')
      UNION ALL SELECT 1 FROM outbox WHERE state='pending'
        AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.conversationId') END=?3
      UNION ALL SELECT 1 FROM native_queue_entries WHERE conversation_id=?3
        AND (COALESCE(json_extract(state_json,'$.state'),'') NOT IN ('delivered','removed','refused')
          OR json_extract(state_json,'$.mutationOperationId') <> entry_id)
      LIMIT 1`).get(launch, `spawn_message_${launch}`, conversation)) {
    throw new ResumeSetupRefused("runtime input or host custody is unresolved");
  }
  const sessionRow = journal.query<{ state_json: string }, [string]>(
    "SELECT state_json FROM entities WHERE kind='session' AND id=?",
  ).get(conversation);
  if (!sessionRow) return;
  const session = JSON.parse(sessionRow.state_json) as RuntimeSession & { handoffWriterWorkV2?: HandoffWriterWork };
  if (session.conversationId !== conversation || session.writerClaim !== null || session.activeTurnId !== null
    || session.liveTurn != null || session.pendingReconfigure != null || session.attentionIds?.length !== 0
    || session.nativeTurnClaims?.length !== 0 || !Array.isArray(session.handoffWriterWorkV2)
    || session.handoffWriterWorkV2.some(writer => writer.turns?.length !== 0)
    || session.recentReceipts.some(receipt => ["pending", "queued", "delivering", "applying", "uncertain"].includes(receipt.status)))
    throw new ResumeSetupRefused("runtime input or host custody is unresolved");
  if (session.host === "unhosted" && session.turn === "idle") return;
  // The runtime projection can retain the registering label after its
  // launch receipt terminalizes. Leave that projection and the historical
  // native evidence to their runtime owner.
  if (session.host !== "registering" || session.turn !== "unknown" || session.artifactPath !== null
    || session.writerStatus?.host !== "unhosted" || session.writerStatus.turn !== "idle"
    || session.writerStatus.activeTurnId !== null || !session.recentReceipts.some(receipt => receipt.operationId === launch
      && receipt.idempotencyKey === launch && receipt.conversationId === conversation && receipt.kind === "spawn"
      && ["failed", "rejected"].includes(receipt.status) && Date.parse(receipt.at) >= Date.parse(row.hostSetupStartedAt!)))
    throw new ResumeSetupRefused("runtime input or host custody is unresolved");
}

function backupDigest(filename: string): string {
  const hash = createHash("sha256");
  const file = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(file);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077
      || fs.existsSync(`${filename}-wal`)) throw new ResumeSetupRefused("backup is not a private standalone database");
    const buffer = Buffer.alloc(256 * 1024);
    for (let count = fs.readSync(file, buffer); count > 0; count = fs.readSync(file, buffer)) {
      hash.update(buffer.subarray(0, count));
    }
    return hash.digest("hex");
  } finally { fs.closeSync(file); }
}

function prepareBackup(source: string, filename: string, approval: ResumeSetupApproval): string {
  if (!fs.existsSync(filename)) {
    const partial = `${filename}.${randomUUID()}.partial`;
    const db = new Database(source, { readonly: true });
    try {
      try {
        fs.closeSync(fs.openSync(partial, "wx", 0o600));
        db.query("VACUUM INTO ?").run(partial);
      } finally { db.close(); }
      const copy = new Database(partial, { readwrite: true, create: false });
      try {
        copy.exec("PRAGMA journal_mode = DELETE");
        const integrity = copy.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
        if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") throw new ResumeSetupRefused("backup integrity failed");
      } finally { copy.close(); }
      fsyncPath(partial);
      fs.linkSync(partial, filename);
    } finally { fs.rmSync(partial, { force: true }); }
  }
  if (databaseFileIdentity(filename) === databaseFileIdentity(source)) throw new ResumeSetupRefused("backup aliases the registry");
  const checksum = backupDigest(filename);
  const copy = openResumeSetupRegistry(filename);
  try {
    const raw = copy.resumeSetupRow(approval.launchId);
    if (!raw || sha256(raw) !== approval.expectedRowSha256) throw new ResumeSetupRefused("backup receipt revision changed");
  } finally { copy.close(); }
  // A predecessor may have stopped just after publishing the backup name.
  fsyncPath(filename);
  fsyncPath(path.dirname(filename));
  return checksum;
}

export function repairAttestedResumeSetup(options: {
  state: string;
  filename: string;
  journalFile: string;
  backupDirectory: string;
  approval: ResumeSetupApproval;
  approvalSha256: string;
  /** Revalidate the checkout and caller's authority while the writer is held. */
  assertAuthority: (owner: ProcessIdentity) => void;
  /** Share the release fence with authority publishers for the final commit. */
  withAuthority: <T>(run: () => T) => T;
  now?: () => number;
}): { outcome: "settled" | "replayed"; receipt: OwnerAttestedResumeSettlement } {
  const { state, filename, journalFile, backupDirectory, approval, approvalSha256 } = options;
  const now = options.now ?? Date.now;
  assertStateMutationAllowed(state);
  if (databaseFileIdentity(state) !== approval.stateIdentity || databaseFileIdentity(filename) !== approval.registryIdentity)
    throw new ResumeSetupRefused("approved registry identity changed");
  if (databaseFileIdentity(journalFile) !== approval.journalIdentity) throw new ResumeSetupRefused("approved runtime journal identity changed");
  const store = openResumeSetupRegistry(filename, true);
  const backupName = `resume-setup-${approvalSha256}.sqlite`;
  const backupFile = path.join(backupDirectory, backupName);
  const replay = (row: ResumeSetupRow) => {
    const receipt = row.ownerAttestedResumeSettlement;
    if (!receipt) return null;
    if (row.state !== "failed" || row.hostSetup || row.admissionOwner || receipt.version !== 1
      || receipt.type !== "owner-attestation" || receipt.approvalSha256 !== approvalSha256
      || !isDeepStrictEqual(receipt.approval, approval) || receipt.backup.name !== backupName)
      throw new ResumeSetupRefused("receipt already settled under different evidence");
    return receipt;
  };
  try {
    const observedRaw = store.resumeSetupRow(approval.launchId);
    const observed = readRow(observedRaw, approval);
    const existing = replay(observed);
    if (!existing) verifyPending(observed, observedRaw!, approval, now());
    const owner = existing?.originalAdmissionOwner ?? observed.admissionOwner!;
    options.assertAuthority(owner);
    // Full SQLite snapshot before taking either writer lock. The exact
    // approved row in it must also match the row read under the writer lock.
    const checksum = existing ? backupDigest(backupFile) : prepareBackup(filename, backupFile, approval);
    if (existing && existing.backup.sha256 !== checksum) throw new ResumeSetupRefused("settlement backup digest mismatch");
    const backupIdentity = databaseFileIdentity(backupFile);
    return options.withAuthority(() => {
      const journal = openCurrentDatabase(journalFile, () => new Database(journalFile, { readwrite: true, create: false }));
      try {
        journal.exec("PRAGMA busy_timeout = 0");
        // Never wait while holding a peer's lock. Hold the journal so no
        // launch-bound runtime command can cross the registry commit.
        journal.exec("BEGIN IMMEDIATE");
        return store.settleAttestedResumeSetup<{ outcome: "settled" | "replayed"; receipt: OwnerAttestedResumeSettlement }>(approval.launchId, (raw, revision) => {
          const current = readRow(raw, approval);
          const committed = replay(current);
          options.assertAuthority(committed?.originalAdmissionOwner ?? current.admissionOwner!);
          if (databaseFileIdentity(state) !== approval.stateIdentity || databaseFileIdentity(filename) !== approval.registryIdentity
            || !backupIdentity || databaseFileIdentity(backupFile) !== backupIdentity
            || databaseFileIdentity(journalFile) !== approval.journalIdentity)
            throw new ResumeSetupRefused("maintenance store or backup changed before commit");
          if (committed) {
            if (committed.backup.sha256 !== checksum) throw new ResumeSetupRefused("settlement backup digest mismatch");
            return { result: { outcome: "replayed", receipt: committed } };
          }
          verifyPending(current, raw!, approval, now());
          if (store.resumeSetupHasActiveDelivery(approval.launchId, current.conversationId))
            throw new ResumeSetupRefused("launch or conversation still owns registry work");
          verifyRuntimeInput(journal, current);
          options.assertAuthority(current.admissionOwner!);
          const { hostSetup, admissionOwner, ...rest } = current;
          const receipt: OwnerAttestedResumeSettlement = {
            type: "owner-attestation", version: 1, approvalSha256, approval, settledAt: new Date(now()).toISOString(),
            registryRevision: revision + 1, backup: { name: backupName, sha256: checksum },
            originalAdmissionOwner: admissionOwner!, originalHostSetup: hostSetup!,
          };
          const terminal: ResumeSetupRow = { ...rest, state: "failed", admissionOwner: null,
            error: "Pre-host resume setup closed by operator-approved owner evidence", ownerAttestedResumeSettlement: receipt };
          return { result: { outcome: "settled", receipt }, replacement: JSON.stringify(terminal) };
        });
      } finally { journal.close(); }
    });
  } finally { store.close(); }
}
