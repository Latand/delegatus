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
  const conversation = normalizeRegistry({ version: 2, entries: {}, receipts: {}, conversations: {
    [CONVERSATION]: { id: CONVERSATION, engine: "codex", generations: [{ id: "fixture-session",
      path: "/fixture/history.jsonl", accountId: null, launchProfile: {}, historyHash: null, host: null,
      createdAt: STARTED, archivedAt: null }] },
  } }).conversations[CONVERSATION]!;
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
    initialSnapshot: normalizeRegistry({ version: 2, entries: {}, conversations: { [conversation.id]: conversation }, receipts: {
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
      journal.query("INSERT INTO native_queue_entries VALUES (?, ?, ?)").run("fixture-input", f.approval.conversationId, input);
      expect(f.run().stderr.toString()).toContain("runtime input or host custody is unresolved");
      expect(journal.query("SELECT state_json FROM native_queue_entries").get()).toEqual({ state_json: input });
      expect(f.receiptRows()).toEqual(before);
      journal.query("DELETE FROM native_queue_entries WHERE entry_id=?").run("fixture-input");
    } finally { journal.close(); }
    const peer = new Database(f.filename);
    try {
      peer.exec(`CREATE TRIGGER fixture_abort_revision BEFORE UPDATE ON registry_meta
        WHEN NEW.key='revision' BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END`);
      const refused = f.run();
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr.toString()).toBe("checkout resume maintenance refused\n");
      expect(f.receiptRows()).toEqual(before);
      expect(f.registry.launchSetupBlocker()).toBe(LAUNCH);
      peer.exec("DROP TRIGGER fixture_abort_revision");
    } finally { peer.close(); }
    expect(f.run().exitCode).toBe(0);
    expect(f.registry.launchSetupBlocker()).toBe(LIVE);
  } finally { f.registry.close(); }
});

test.skipIf(process.platform !== "linux")("fences accepted conversation deliveries until their outcome is terminal", () => {
  const f = fixture();
  try {
    const before = f.receiptRows();
    const conversation = f.registry.ensureConversation("codex", "/fixture/history.jsonl", null);
    const delivery = f.registry.holdDelivery(conversation.id, "accepted user input", "accepted-input-key");
    expect(delivery.state).toBe("assigned");
    const assigned = f.registry.snapshot();
    expect(f.run().stderr.toString()).toContain("launch or conversation still owns registry work");
    expect(f.receiptRows()).toEqual(before);
    expect(f.registry.snapshot().heldDeliveries[delivery.id]).toEqual(assigned.heldDeliveries[delivery.id]);
    expect(f.registry.snapshot().deliveryOperationOwners[delivery.command.operationId])
      .toEqual(assigned.deliveryOperationOwners[delivery.command.operationId]);

    f.registry.recordDeliveryOutcome(delivery.id, "delivery-uncertain");
    const uncertain = f.registry.snapshot();
    expect(f.run().stderr.toString()).toContain("launch or conversation still owns registry work");
    expect(f.receiptRows()).toEqual(before);
    expect(f.registry.snapshot().heldDeliveries[delivery.id]).toEqual(uncertain.heldDeliveries[delivery.id]);
    expect(f.registry.snapshot().deliveryOperationOwners[delivery.command.operationId])
      .toEqual(uncertain.deliveryOperationOwners[delivery.command.operationId]);

    f.registry.recordDeliveryOutcome(delivery.id, "failed");
    expect(f.run().exitCode).toBe(0);
    expect(f.registry.snapshot().heldDeliveries[delivery.id]).toMatchObject({
      state: "failed", text: "accepted user input",
    });
  } finally { f.registry.close(); }
});

test.skipIf(process.platform !== "linux")("conversation aliases keep their unresolved delivery rows fenced", () => {
  const f = fixture();
  const alias = `conversation_${fixtureId(9)}`;
  const runtimeAliasId = alias as `conversation_${string}`;
  const otherConversation = `conversation_${fixtureId(10)}` as `conversation_${string}`;
  const copy = path.join(f.state, "alias-registry.sqlite");
  const runtimeCopy = path.join(f.state, "runtime-alias-registry.sqlite");
  try {
    const conversation = f.registry.ensureConversation("codex", "/fixture/history.jsonl", null);
    expect(String(conversation.id)).toBe(f.approval.conversationId);
    const delivery = f.registry.holdDelivery(conversation.id, "alias accepted input", "alias-input-key");
    const withDelivery = f.registry.snapshot();
    withDelivery.conversationAliases[alias] = f.approval.conversationId as `conversation_${string}`;
    withDelivery.heldDeliveries[delivery.id]!.conversationId = runtimeAliasId;
    withDelivery.heldDeliveries[delivery.id]!.runtimeConversationId = runtimeAliasId;
    withDelivery.deliveryOperationOwners[delivery.command.operationId]!.conversationId = runtimeAliasId;
    withDelivery.deliveryOperationOwners[delivery.command.operationId]!.runtimeConversationId = runtimeAliasId;
    const store = new SqliteAgentRegistryStore(copy, { normalize: normalizeRegistry, initialSnapshot: withDelivery });
    try { expect(store.resumeSetupHasActiveDelivery(LAUNCH, f.approval.conversationId)).toBe(true); }
    finally { store.close(); }

    const runtimeAlias = { ...withDelivery,
      heldDeliveries: { ...withDelivery.heldDeliveries,
        [delivery.id]: { ...withDelivery.heldDeliveries[delivery.id]!,
          conversationId: otherConversation, runtimeConversationId: runtimeAliasId } },
      deliveryOperationOwners: { ...withDelivery.deliveryOperationOwners,
        [delivery.command.operationId]: { ...withDelivery.deliveryOperationOwners[delivery.command.operationId]!,
          conversationId: otherConversation, runtimeConversationId: otherConversation } },
    };
    const runtimeStore = new SqliteAgentRegistryStore(runtimeCopy, { normalize: normalizeRegistry, initialSnapshot: runtimeAlias });
    try { expect(runtimeStore.resumeSetupHasActiveDelivery(LAUNCH, f.approval.conversationId)).toBe(true); }
    finally { runtimeStore.close(); }
    const before = f.receiptRows(runtimeCopy);
    const approval = { ...f.approval, registryIdentity: databaseFileIdentity(runtimeCopy)!, expectedRowSha256: sha256(before[0]!) };
    expect(() => repairAttestedResumeSetup({
      state: f.state, filename: runtimeCopy, journalFile: f.journal, backupDirectory: f.backupDirectory,
      approval, approvalSha256: sha256(JSON.stringify(approval)),
      now: () => Date.parse(OBSERVED), assertAuthority: () => {}, withAuthority: run => run(),
    })).toThrow("launch or conversation still owns registry work");
    expect(f.receiptRows(runtimeCopy)).toEqual(before);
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
    const targetReceipt = { operationId: LAUNCH, idempotencyKey: LAUNCH, conversationId: f.approval.conversationId,
      kind: "spawn", status: "failed", at: OBSERVED };
    const projection = {
      conversationId: f.approval.conversationId, host: "registering", turn: "unknown", writerClaim: null, activeTurnId: null,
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
      save.run(f.approval.conversationId, JSON.stringify(candidate));
      expect(f.run().stderr.toString()).toContain("runtime input or host custody is unresolved");
      expect(f.receiptRows()).toEqual(before);
    }
    save.run(f.approval.conversationId, JSON.stringify(projection));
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
    fs.chmodSync(verdicts, 0o775);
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
    const recorded = captureProcessIdentity(process.pid);
    const serving = { pid: recorded.pid, startIdentity: recorded.startIdentity!.split(":").at(-1), state: "healthy" };
    write(launcher, { version: 1, launcher: serving, web: serving, runtimeHost: serving, socket: "/fixture/socket",
      requestFile: request, releasePointer: pointer, checkout: "/fixture/checkout", releasesDir: "/fixture/releases" });

    const config = path.join(f.state, "checkout-plan.json");
    const planValue = { installId: INSTALL, baselinePointer: { sha: approval.baselineSha }, target: approval.targetSha,
      checkoutHead: "c".repeat(40), checkout: "/fixture/checkout", releaseDir: `/fixture/releases/${approval.targetSha.slice(0, 12)}`,
      stateDir: f.state, bun: process.execPath, unit: "delegatus.service", tokenFile: "/fixture/token.env",
      verificationFile: "/fixture/verification.json" };
    write(config, planValue);
    const env: NodeJS.ProcessEnv = { ...process.env, LLV_STATE_DIR: f.state, LLV_RESUME_REPAIR_POINTER_DIGEST: pointerDigest };
    delete env.LLV_VIEWER_DEPLOY_TARGET;
    const pythonCheck = `
import contextlib, fcntl, json, pathlib, runpy, subprocess, sys
wrapper_path = sys.argv[1]
wrapper = runpy.run_path(wrapper_path)
config, approval, digest, backup, artifact_sha, artifact, scenario = sys.argv[2:]
plan = json.loads(pathlib.Path(config).read_text())
class Adapter:
    def __init__(self):
        self.plan = {**plan, 'checkoutHead': None} if scenario == 'changed-plan' else plan
        self.state, self.install = pathlib.Path(plan['stateDir']), plan['installId']
        self.checkout, self.release = pathlib.Path(plan['checkout']), pathlib.Path(plan['releaseDir'])
        self.baseline, self.target = plan['baselinePointer'], plan['target']
        update = self.state / 'self-update'
        self.pointer = update / ('release-' + self.install + '.json')
        self.record_file = update / ('launcher-' + self.install + '.json')
        self.request_file = update / ('request-' + self.install + '.json')
        self.trial_file = update / ('trial-' + self.install + '.json')
    def head(self, target):
        if pathlib.Path(target) == pathlib.Path(artifact): return artifact_sha
        if pathlib.Path(target) == self.checkout: return plan['checkoutHead']
        if pathlib.Path(target) == self.release: return plan['target']
        raise AssertionError('unexpected head target')
    def command(self, *args, **kwargs):
        if scenario == 'dependency-error': raise RuntimeError(config)
        return scenario == 'dirty'
    def pending_update(self): return scenario == 'custody'
    def jobs(self): return []
    def serving(self): return {}
    def close(self): pass
deploy = {'Checkout': lambda unused: Adapter(), 'path_present': lambda unused: False,
          'ready': lambda *unused, **kwargs: scenario != 'serving',
          'census_environment': lambda state: {
              key: value for key, value in __import__('os').environ.items()
              if key in {'PATH','HOME','TMPDIR','LANG','LANGUAGE','LC_ALL','LC_CTYPE','TZ'}
          } | {'LLV_STATE_DIR': str(state), 'LLV_VIEWER_CONTROL_URL': 'http://127.0.0.1:1'}}
real_run_path = runpy.run_path
runpy.run_path = lambda filename, *args, **kwargs: (
    deploy if pathlib.Path(filename).name == 'deploy-checkout.py' else real_run_path(filename, *args, **kwargs))
sys.argv = [wrapper_path, '--config', config, '--approval', approval, '--approval-digest', digest,
            '--artifact-sha', artifact_sha, '--backup-dir', backup]
if scenario != 'apply': sys.argv.append('--check-only')
if scenario == 'timeout':
    def time_out(command, **kwargs):
        raise subprocess.TimeoutExpired(command, kwargs['timeout'])
    subprocess.run = time_out
with contextlib.ExitStack() as stack:
    if scenario == 'held-lock':
        lock = stack.enter_context(open(Adapter().state / 'deploy-verdicts' / ('lock-' + plan['installId']), 'a'))
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    raise SystemExit(wrapper['main']())
`;
    const wrapper = path.resolve(import.meta.dir, "../../../scripts/repair-checkout-resume.py");
    const runWrapper = (scenario = "check", approvalDigest = digest) => Bun.spawnSync(
      ["python3", "-c", pythonCheck, wrapper, config, plan, approvalDigest, f.backupDirectory,
        "d".repeat(40), path.resolve(import.meta.dir, "../../.."), scenario],
      { env, stdout: "pipe", stderr: "pipe", timeout: 15_000 },
    );
    function expectWrapperRefusal(result: ReturnType<typeof runWrapper>, reason: string) {
      expect(result.exitCode).toBe(2);
      expect(result.stdout.toString()).toBe("");
      expect(result.stderr.toString()).toBe(`${reason}\n`);
    }
    const refusal = "Checkout resume maintenance refused";
    const before = f.receiptRows();
    const wrapperCheck = runWrapper();
    expect(wrapperCheck.stderr.toString()).toBe("");
    expect(wrapperCheck.exitCode).toBe(0);
    expect(JSON.parse(wrapperCheck.stdout.toString())).toMatchObject({ outcome: "checked", mode: "apply", authority: "checkout-install" });
    expect(f.registry.launchSetupBlocker()).toBe(LAUNCH);
    expect(fs.readdirSync(f.backupDirectory)).toEqual([]);

    for (const [scenario, reason] of [
      ["changed-plan", "checkout plan changed"],
      ["dirty", "clean reviewed maintenance revision required"],
      ["held-lock", "checkout installation lock busy"],
      ["custody", "checkout installation custody changed"],
      ["serving", "serving checkout identity unavailable"],
      ["timeout", "checkout resume maintenance child timed out"],
    ]) expectWrapperRefusal(runWrapper(scenario), `${refusal}: ${reason}`);
    expectWrapperRefusal(runWrapper("dependency-error"), refusal);
    expectWrapperRefusal(Bun.spawnSync(["python3", wrapper, "--config", "--fixture-private-argument"], {
      env, stdout: "pipe", stderr: "pipe", timeout: 15_000,
    }), `${refusal}: valid maintenance arguments required`);
    expectWrapperRefusal(runWrapper("check", sha256("other approval")), `${refusal}: approval digest mismatch`);
    fs.chmodSync(verdicts, 0o777);
    expectWrapperRefusal(runWrapper(), `${refusal}: checkout installation lock directory unavailable`);
    fs.chmodSync(verdicts, 0o775);
    fs.unlinkSync(lock);
    fs.symlinkSync(plan, lock);
    expectWrapperRefusal(runWrapper(), `${refusal}: checkout installation lock unavailable`);
    fs.unlinkSync(lock);
    write(config, { ...planValue, target: "e".repeat(40) });
    expectWrapperRefusal(runWrapper(), `${refusal}: checkout plan differs from approved repair`);
    write(config, { ...planValue, stateDir: path.join(f.state, "foreign-state") });
    const mismatchedState = Bun.spawnSync(["python3", wrapper, "--config", config, "--approval", plan,
      "--approval-digest", digest, "--artifact-sha", "d".repeat(40), "--backup-dir", f.backupDirectory,
      "--check-only"], { env, stdout: "pipe", stderr: "pipe", timeout: 15_000 });
    expectWrapperRefusal(mismatchedState, `${refusal}: LLV_STATE_DIR must explicitly match the plan`);
    write(config, planValue);
    const validRecord = fs.readFileSync(launcher);
    write(launcher, { ...JSON.parse(validRecord.toString()), checkout: "/fixture/foreign-checkout" });
    expectWrapperRefusal(runWrapper(), `${refusal}: checkout launcher topology differs from plan`);
    fs.writeFileSync(launcher, validRecord);
    expect(f.receiptRows()).toEqual(before);
    expect(fs.readdirSync(f.backupDirectory)).toEqual([]);
    const journalWriter = new Database(f.journal);
    try {
      journalWriter.exec("BEGIN IMMEDIATE");
      const busy = runWrapper("apply");
      expect(busy.exitCode).toBe(1);
      expect(busy.stdout.toString()).toBe("");
      expect(busy.stderr.toString()).toBe("SQLITE_BUSY\n");
    } finally { journalWriter.close(); }
    expect(f.receiptRows()).toEqual(before);

    write(path.join(f.state, "viewer-release.json"), { endpoint: "http://127.0.0.1:1", revision: "e".repeat(40) });
    const mismatchedTarget = runWrapper();
    expect(mismatchedTarget.exitCode).not.toBe(0);
    expect(mismatchedTarget.stderr.toString()).toContain("serving checkout authority changed");
    expect(f.registry.launchSetupBlocker()).toBe(LAUNCH);
    fs.unlinkSync(path.join(f.state, "viewer-release.json"));

    write(path.join(f.state, "hot-state-authority.json"), { schemaVersion: 1, epoch: 1,
      mode: "sqlite", releaseRevision: "e".repeat(40), updatedAt: OBSERVED,
      activationReadyAt: OBSERVED, releaseReadyAt: OBSERVED });
    write(path.join(f.state, "viewer-release.json"), { endpoint: "http://127.0.0.1:1", revision: approval.baselineSha });
    const mismatchedAuthority = runWrapper();
    expect(mismatchedAuthority.exitCode).not.toBe(0);
    expect(mismatchedAuthority.stderr.toString()).toContain("serving checkout authority changed");
    expect(f.registry.launchSetupBlocker()).toBe(LAUNCH);

    write(path.join(f.state, "hot-state-authority.json"), { schemaVersion: 1, epoch: 1,
      mode: "sqlite", releaseRevision: approval.baselineSha, updatedAt: OBSERVED,
      activationReadyAt: OBSERVED, releaseReadyAt: OBSERVED });
    write(path.join(f.state, "viewer-release.json"), { endpoint: "http://127.0.0.1:1", revision: approval.baselineSha });

    const lockValidation = `
import os, pathlib, runpy, sys
module = runpy.run_path(sys.argv[1]); directory = pathlib.Path(sys.argv[2])
os.chmod(directory, 0o775)
assert module['owned_lock_directory'](directory)
os.chmod(directory, 0o777)
assert not module['owned_lock_directory'](directory)
os.chmod(directory, 0o775)
original = os.getuid; os.getuid = lambda: original() + 1
assert not module['owned_lock_directory'](directory)
`;
    expect(Bun.spawnSync(["python3", "-c", lockValidation, wrapper, verdicts], {
      stdout: "pipe", stderr: "pipe", timeout: 5_000,
    }).exitCode).toBe(0);

    const args = [process.execPath, "--no-env-file", cli, "apply", plan, digest, f.backupDirectory];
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
    const settled = runWrapper("apply");
    expect(settled.stderr.toString()).toBe("");
    expect(settled.exitCode).toBe(0);
    expect(f.registry.launchSetupBlocker()).toBe(LIVE);
  } finally { f.registry.close(); }
});

test.skipIf(process.platform !== "linux")("maintenance emits fixed system categories without private details", () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "maintenance-"));
  try {
    const env = { ...process.env, LLV_STATE_DIR: state };
    const missing = Bun.spawnSync([process.execPath, cli, "inspect-copy", "private-input"], { env });
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr.toString()).toBe("ENOENT\n");
    for (const code of ["ENOENT", "EACCES", "EBUSY", "SQLITE_BUSY", "private-value"]) {
      const expected = code === "private-value" ? "checkout resume maintenance refused" : code;
      const child = Bun.spawnSync([process.execPath, "-e", `
        import { maintenanceFailure } from ${JSON.stringify(cli)};
        console.log(maintenanceFailure(Object.assign(new Error("private-path"), { code: process.argv.at(-1) })));
      `, code], { env });
      expect(child.stdout.toString().trim()).toBe(expected);
      const wrapper = Bun.spawnSync(["python3", "-c", `
import errno, runpy, sqlite3, sys
code = sys.argv[2]
error = sqlite3.OperationalError("private-path") if code.startswith("SQLITE_") else OSError(getattr(errno, code, -1), "private-path")
if code.startswith("SQLITE_"): error.sqlite_errorname = code
print(runpy.run_path(sys.argv[1])["maintenance_failure"](error))
`, cli.replace(/\.ts$/, ".py"), code], { env });
      expect(wrapper.stdout.toString().trim()).toBe(code === "private-value" ? "None" : code);
    }
  } finally { fs.rmSync(state, { recursive: true, force: true }); }
});
