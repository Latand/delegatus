import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { captureProcessIdentity, systemBootEpoch, type ProcessIdentity } from "@/lib/processIdentity";
import { databaseFileIdentity } from "@/lib/state/currentDatabase";
import { RuntimeJournal } from "@/runtime-host/journal";
import { AgentRegistry, launchSetupIdentities, normalizeRegistry, type SpawnReceipt } from "./registry";
import { publishRegistryBackendIdentity } from "./registryBackendIdentity";
import { SqliteAgentRegistryStore } from "./sqliteRegistryStore";
import { openResumeSetupRegistry, repairAttestedResumeSetup, sha256, type ResumeSetupApproval } from "./ownerAttestedResumeRepair";

const fixtureId = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const LAUNCH = fixtureId(1);
const LIVE = fixtureId(2);
const UNCERTAIN = fixtureId(3);
const CONVERSATION = `conversation_${fixtureId(4)}` as const;
const INSTALL = "1234567890abcdef";
const STARTED = "2026-01-01T00:00:00.000Z";
const OBSERVED = "2026-01-01T00:06:00.000Z";
const ROOT = { pid: 2_000_000_001, startIdentity: "2000000001:100", bootEpoch: systemBootEpoch()! };
const cli = path.resolve(import.meta.dir, "../../../scripts/repair-checkout-resume.ts");
const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(root: ProcessIdentity = ROOT, artifactPath = "/fixture/history.jsonl") {
  const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "resume-setup-")));
  scratch.push(state);
  const backupDirectory = path.join(state, "recovery");
  fs.mkdirSync(backupDirectory, { mode: 0o700 });
  const legacy = path.join(state, "agent-registry.json");
  const filename = path.join(state, "agent-registry.sqlite");
  const journal = path.join(state, `runtime-events-${INSTALL}.sqlite`);
  const owner = captureProcessIdentity(process.pid);
  const row: Partial<SpawnReceipt> = {
    launchId: LAUNCH, conversationId: CONVERSATION, purpose: "resume-successor", engine: "codex",
    cwd: "/fixture", transport: "structured", admissionOwner: owner, state: "starting",
    resumeSourcePath: "/fixture/history.jsonl", artifactPath, artifactLifecycle: "pending",
    createdAt: STARTED, hostSetupStartedAt: STARTED,
    hostSetup: { phase: "executing", execPermitGranted: true, execProcessRecorded: true,
      cleanupIncomplete: true, cleanupTreeUnverified: true, processes: [root], cleanupUnresolvedPids: [root.pid] },
    hostExit: { process: { ...ROOT, pid: 2_000_000_002, startIdentity: "2000000002:100" },
      stop: null, exit: { at: STARTED, code: 0, signal: null } },
  };
  const store = new SqliteAgentRegistryStore(filename, {
    normalize: normalizeRegistry,
    initialSnapshot: normalizeRegistry({ version: 2, entries: {}, receipts: {
      [LAUNCH]: row,
      [LIVE]: { ...row, launchId: LIVE, state: "failed", hostSetup: { ...row.hostSetup, processes: [owner] } },
      [UNCERTAIN]: { ...row, launchId: UNCERTAIN, state: "failed" },
    } }),
  });
  publishRegistryBackendIdentity(legacy, "sqlite", filename);
  const runtime = new RuntimeJournal(journal, { structuredHosts: true });
  runtime.close();
  fs.chmodSync(journal, 0o600);
  const original = store.resumeSetupRow(LAUNCH)!;
  const approval: ResumeSetupApproval = {
    version: 1, mode: "copy", installId: INSTALL, baselineSha: "a".repeat(40), targetSha: "b".repeat(40),
    stateIdentity: databaseFileIdentity(state)!, registryIdentity: databaseFileIdentity(filename)!,
    journalIdentity: databaseFileIdentity(journal)!,
    launchId: LAUNCH, conversationId: CONVERSATION, expectedRowSha256: sha256(original),
    evidence: { type: "owner-attestation", approvalRef: "operator-decision", observationRef: "owner-observation",
      observationSha256: sha256("fixture observation"), inputPreservationSha256: sha256("fixture terminal input evidence"),
      observedAt: OBSERVED, bootEpoch: ROOT.bootEpoch },
  };
  store.close();
  const registry = new AgentRegistry(legacy, undefined, undefined, { sqliteMode: "sqlite" });
  const plan = path.join(state, "approval.json");
  function run(approved = approval, digestOverride?: string) {
    const bytes = JSON.stringify(approved);
    fs.writeFileSync(plan, bytes, { mode: 0o600 });
    const digest = digestOverride ?? sha256(bytes);
    return Bun.spawnSync([process.execPath, "--no-env-file", cli, "copy", plan, digest, backupDirectory], {
      env: { ...process.env, LLV_STATE_DIR: state }, stdout: "pipe", stderr: "pipe", timeout: 15_000,
    });
  }
  const receiptRows = (file = filename) => {
    const reader = openResumeSetupRegistry(file);
    try { return [LAUNCH, LIVE, UNCERTAIN].map(launch => reader.resumeSetupRow(launch)); }
    finally { reader.close(); }
  };
  return { state, filename, journal, registry, approval, run, receiptRows, backupDirectory };
}

test.skipIf(process.platform !== "linux")("a fresh process closes one receipt and keeps the backup and native evidence", () => {
  const f = fixture();
  const before = f.receiptRows();
  const reader = f.registry;
  try {
    expect(reader.launchSetupBlocker()).toBe(LAUNCH);
    const result = f.run();
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    const settled = JSON.parse(result.stdout.toString());
    expect(settled).toMatchObject({ outcome: "settled", type: "owner-attestation" });
    const after = f.receiptRows();
    expect(after.slice(1)).toEqual(before.slice(1));
    const original = JSON.parse(before[0]!);
    const terminal = JSON.parse(after[0]!);
    expect(terminal).toMatchObject({ state: "failed", admissionOwner: null, hostExit: original.hostExit,
      artifactPath: original.resumeSourcePath, artifactLifecycle: "pending",
      ownerAttestedResumeSettlement: { type: "owner-attestation", approval: f.approval,
        originalHostSetup: original.hostSetup, originalAdmissionOwner: original.admissionOwner,
        backup: { sha256: settled.backupSha256 } } });
    expect(terminal.hostSetup).toBeUndefined();
    expect(reader.launchSetupBlocker()).toBe(LIVE);
    expect(launchSetupIdentities(reader.spawnReceipt(UNCERTAIN)!)).toContainEqual(ROOT);
    const retry = f.run();
    expect(retry.exitCode).toBe(0);
    expect(JSON.parse(retry.stdout.toString())).toEqual({ ...settled, outcome: "replayed" });
    expect(f.run({ ...f.approval, evidence: { ...f.approval.evidence, observationRef: "replacement-evidence" } }).exitCode).toBe(1);
    expect(f.receiptRows()).toEqual(after);

    // Replay the serving writer, then its retention/rehydration path.
    reader.failStructuredSpawn(LAUNCH, "late failure", { announce: false });
    reader.setReceiptViewerMcpTransport(LAUNCH, "stdio");
    const updated = f.receiptRows()[0]!;
    expect(JSON.parse(updated).ownerAttestedResumeSettlement).toEqual(terminal.ownerAttestedResumeSettlement);
    reader.archiveInactiveRows();
    expect(reader.launchSetupBlocker()).toBe(LIVE);
    expect(f.receiptRows()[0]).toBe(updated);

    const backup = path.join(f.backupDirectory, terminal.ownerAttestedResumeSettlement.backup.name);
    expect(sha256(fs.readFileSync(backup))).toBe(settled.backupSha256);
    const restored = path.join(f.state, "restored.sqlite");
    fs.copyFileSync(backup, restored, fs.constants.COPYFILE_EXCL);
    expect(f.receiptRows(restored)).toEqual(before);
    const restoreReader = new AgentRegistry(path.join(f.state, "restored.json"), undefined, undefined, { sqliteMode: "sqlite" });
    try { expect(restoreReader.launchSetupBlocker()).toBe(LAUNCH); }
    finally { restoreReader.close(); }
    fs.unlinkSync(backup);
    expect(f.run().exitCode).toBe(1);
    expect(f.receiptRows()[0]).toBe(updated);
  } finally { reader.close(); }
});

test.skipIf(process.platform !== "linux")("refuses a stale or foreign approval and a live or uncertain writer", () => {
  const f = fixture();
  try {
    const before = f.receiptRows();
    expect(f.run(f.approval, sha256("other approval")).exitCode).toBe(1);
    expect(f.run({ ...f.approval, registryIdentity: "1:2" }).exitCode).toBe(1);
    expect(f.run({ ...f.approval, expectedRowSha256: sha256("other revision") }).exitCode).toBe(1);
    expect(f.run({ ...f.approval, launchId: LIVE, expectedRowSha256: sha256(before[1]!) }).exitCode).toBe(1);
    const db = new Database(f.filename);
    try {
      db.exec("BEGIN IMMEDIATE");
      const refused = f.run();
      expect(refused.stderr.toString()).toContain("agent registry writer busy");
      expect(refused.exitCode).toBe(1);
      db.exec("ROLLBACK");
    } finally { db.close(); }
    expect(f.receiptRows()).toEqual(before);
    expect(f.registry.launchSetupBlocker()).toBe(LAUNCH);
    expect(f.run().exitCode).toBe(0);
  } finally { f.registry.close(); }
});

test.skipIf(process.platform !== "linux")("leaves accepted runtime input intact and rolls back an interrupted registry write", () => {
  const f = fixture();
  try {
    const before = f.receiptRows();
    const journal = new Database(f.journal);
    try {
      const input = JSON.stringify({ state: "unknown", payload: "fixture input" });
      journal.query("INSERT INTO native_queue_entries VALUES (?, ?, ?)").run("fixture-input", CONVERSATION, input);
      expect(f.run().stderr.toString()).toContain("runtime input or host custody is unresolved");
      expect(journal.query("SELECT state_json FROM native_queue_entries").get()).toEqual({ state_json: input });
      expect(f.receiptRows()).toEqual(before);
      journal.query("DELETE FROM native_queue_entries WHERE entry_id=?").run("fixture-input");
    } finally { journal.close(); }
    const peer = new Database(f.filename);
    try {
      peer.exec(`CREATE TRIGGER fixture_abort_revision BEFORE UPDATE ON registry_meta
        WHEN NEW.key='revision' BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END`);
      expect(f.run().exitCode).toBe(1);
      expect(f.receiptRows()).toEqual(before);
      expect(f.registry.launchSetupBlocker()).toBe(LAUNCH);
      peer.exec("DROP TRIGGER fixture_abort_revision");
    } finally { peer.close(); }
    expect(f.run().exitCode).toBe(0);
    expect(f.registry.launchSetupBlocker()).toBe(LIVE);
  } finally { f.registry.close(); }
});

test.skipIf(process.platform !== "linux")("a peer can advance the receipt after backup and win the compare-and-set", () => {
  const f = fixture();
  try {
    const before = f.receiptRows();
    expect(() => repairAttestedResumeSetup({
      state: f.state, filename: f.filename, journalFile: f.journal, backupDirectory: f.backupDirectory,
      approval: f.approval, approvalSha256: sha256(JSON.stringify(f.approval)),
      now: () => Date.parse(OBSERVED), assertAuthority: () => {},
      withAuthority: run => {
        f.registry.setReceiptViewerMcpTransport(LAUNCH, "stdio");
        return run();
      },
    })).toThrow("approved receipt revision changed");
    const after = f.receiptRows();
    expect(after.slice(1)).toEqual(before.slice(1));
    expect(JSON.parse(after[0]!)).toMatchObject({ state: "starting", viewerMcpTransport: "stdio" });
    expect(f.registry.launchSetupBlocker()).toBe(LAUNCH);
    expect(f.run().exitCode).toBe(1);
  } finally { f.registry.close(); }
});

test.skipIf(process.platform !== "linux")("an approved row still refuses fresh live or unverified setup evidence", () => {
  for (const root of [captureProcessIdentity(process.pid), { ...ROOT, startIdentity: null }]) {
    const f = fixture(root);
    try {
      const before = f.receiptRows();
      const refused = f.run();
      expect(refused.stderr.toString()).toContain("setup process identity is live or unverified");
      expect(refused.exitCode).toBe(1);
      expect(f.receiptRows()).toEqual(before);
      expect(f.registry.launchSetupBlocker()).toBe(LAUNCH);
      expect(fs.readdirSync(f.backupDirectory)).toEqual([]);
    } finally { f.registry.close(); }
  }
});

test.skipIf(process.platform !== "linux")("a reserved path outside the resume source keeps setup fenced", () => {
  const f = fixture(ROOT, "/fixture/other.jsonl");
  try {
    const before = f.receiptRows();
    const outcome = f.run();
    expect(outcome.exitCode).toBe(1);
    expect(outcome.stderr.toString()).toContain("receipt is outside the stale unstaged resume scope");
    expect(f.receiptRows()).toEqual(before);
    expect(f.registry.launchSetupBlocker()).toBe(LAUNCH);
  } finally { f.registry.close(); }
});

test.skipIf(process.platform !== "linux")("a compacted registering projection requires a matching terminal launch and empty custody", () => {
  const f = fixture();
  const journal = new Database(f.journal);
  try {
    const targetReceipt = { operationId: LAUNCH, idempotencyKey: LAUNCH, conversationId: CONVERSATION,
      kind: "spawn", status: "failed", at: OBSERVED };
    const projection = {
      conversationId: CONVERSATION, host: "registering", turn: "unknown", writerClaim: null, activeTurnId: null,
      liveTurn: null, pendingReconfigure: null, artifactPath: null, attentionIds: [], nativeTurnClaims: [],
      writerStatus: { host: "unhosted", turn: "idle", activeTurnId: null },
      nativeTurnSeen: true, handoffWriterWorkV2: [{ turns: [] }], recentReceipts: [targetReceipt],
    };
    const save = journal.query(`INSERT INTO entities(kind,id,revision,state_json,checkpoint_seq)
      VALUES ('session',?,1,?,0) ON CONFLICT(kind,id) DO UPDATE SET state_json=excluded.state_json`);
    const before = f.receiptRows();
    for (const candidate of [
      { ...projection, recentReceipts: [{ ...targetReceipt, operationId: LIVE }] },
      { ...projection, nativeTurnClaims: [{}] },
      { ...projection, handoffWriterWorkV2: [{ turns: [{}] }] },
      { ...projection, writerClaim: "fixture:1" },
    ]) {
      save.run(CONVERSATION, JSON.stringify(candidate));
      expect(f.run().stderr.toString()).toContain("runtime input or host custody is unresolved");
      expect(f.receiptRows()).toEqual(before);
    }
    save.run(CONVERSATION, JSON.stringify(projection));
    const settled = f.run();
    expect(settled.stderr.toString()).toBe("");
    expect(settled.exitCode).toBe(0);
    expect(f.registry.launchSetupBlocker()).toBe(LIVE);
    expect(journal.query("SELECT state_json FROM entities").get()).toEqual({ state_json: JSON.stringify(projection) });
  } finally { journal.close(); f.registry.close(); }
});

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("the apply child requires its checkout lock and serving identity", () => {
  const f = fixture();
  try {
    const approval = { ...f.approval, mode: "apply" as const };
    const update = path.join(f.state, "self-update");
    const verdicts = path.join(f.state, "deploy-verdicts");
    for (const dir of [update, verdicts]) fs.mkdirSync(dir, { mode: 0o700 });
    const pointer = path.join(update, `release-${INSTALL}.json`);
    const request = path.join(update, `request-${INSTALL}.json`);
    const launcher = path.join(update, `launcher-${INSTALL}.json`);
    const plan = path.join(f.state, "apply-approval.json");
    const lock = path.join(verdicts, `lock-${INSTALL}`);
    function write(file: string, value: unknown) {
      const body = JSON.stringify(value);
      fs.writeFileSync(file, body, { mode: 0o600 });
      return sha256(body);
    }
    const digest = write(plan, approval);
    const pointerDigest = write(pointer, { sha: approval.baselineSha });
    write(path.join(f.state, "hot-state-authority.json"), { schemaVersion: 1, epoch: 1,
      mode: "sqlite", releaseRevision: approval.baselineSha, updatedAt: OBSERVED,
      activationReadyAt: OBSERVED, releaseReadyAt: OBSERVED });
    write(path.join(f.state, "viewer-release.json"), { endpoint: "http://127.0.0.1:1", revision: approval.baselineSha });
    const recorded = captureProcessIdentity(process.pid);
    const serving = { pid: recorded.pid, startIdentity: recorded.startIdentity!.split(":").at(-1), state: "healthy" };
    write(launcher, { version: 1, launcher: serving, web: serving, runtimeHost: serving, socket: "/fixture/socket",
      requestFile: request, releasePointer: pointer, checkout: "/fixture/checkout", releasesDir: "/fixture/releases" });

    const args = [process.execPath, "--no-env-file", cli, "apply", plan, digest, f.backupDirectory];
    const env = { ...process.env, LLV_STATE_DIR: f.state, LLV_RESUME_REPAIR_POINTER_DIGEST: pointerDigest };
    const refused = Bun.spawnSync([...args, "3"], { env, stdout: "pipe", stderr: "pipe", timeout: 15_000 });
    expect(refused.exitCode).toBe(1);
    expect(f.registry.launchSetupBlocker()).toBe(LAUNCH);
    const locked = `
import fcntl, subprocess, sys
with open(sys.argv[1], "a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    raise SystemExit(subprocess.run(sys.argv[2:] + [str(lock.fileno())],
                                   pass_fds=(lock.fileno(),), check=False).returncode)
`;
    expect(Bun.spawnSync(["python3", "-c", locked, lock, ...args], {
      env: { ...env, LLV_RESUME_REPAIR_POINTER_DIGEST: sha256("other pointer") },
      stdout: "pipe", stderr: "pipe", timeout: 15_000,
    }).stderr.toString()).toContain("checkout release pointer changed");
    expect(f.registry.launchSetupBlocker()).toBe(LAUNCH);
    const settled = Bun.spawnSync(["python3", "-c", locked, lock, ...args], {
      env, stdout: "pipe", stderr: "pipe", timeout: 15_000,
    });
    expect(settled.stderr.toString()).toBe("");
    expect(settled.exitCode).toBe(0);
    expect(f.registry.launchSetupBlocker()).toBe(LIVE);
  } finally { f.registry.close(); }
});
