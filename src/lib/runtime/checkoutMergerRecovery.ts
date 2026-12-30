import type { Database } from "bun:sqlite";
import type { Pipeline } from "@/lib/pipelines/types";
import fs from "node:fs";
import path from "node:path";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { LIVE_CHILD_HOST_STATES, structuredClaimIdentity, type RegistryFile } from "@/lib/agent/registry";
import { conversationAgentRole } from "@/lib/agent/spawnAdmission";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import { registryConversationsForEntryKey, registryRowsMatching } from "@/lib/agent/sqliteRegistryStore";
import { isMergeBatchRunBranch } from "@/lib/forge/mergeBatchTitle";
import { processIdentityStatus, sameRecordedProcessIdentity, type ProcessIdentity } from "@/lib/processIdentity";
import { readHostExit } from "./hostExit";
import { interruptionObligationId } from "./interruptionObligations";
import { readTranscriptCutEvidence } from "./liveness";

export const CHECKOUT_MERGER_CAPTURE = "checkout-mergers.json";
export const CHECKOUT_MERGER_LIMIT = 200;
export const CHECKOUT_MERGER_WINDOW_MS = 15 * 60_000;
export const CHECKOUT_MERGER_BOUNDARY = "checkout-merger:";
export const CHECKOUT_MERGER_OPERATION_PREFIX = "checkout_merger_";

type Batch = { directory: string; identity: string; branch: string };

export type CheckoutMerger = {
  conversationId: ViewerConversationId;
  engine: "claude" | "codex";
  sessionId: string;
  path: string;
  claimEpoch: number;
  process: ProcessIdentity;
  writer: ProcessIdentity | null;
  batch: Batch | null;
  turnState?: "busy" | "idle";
};

export type CheckoutMergerCut = CheckoutMerger & { capturedAt: string; boundary: string; admissionProof?: "fresh-cut-v1" };

export function standaloneMerger(file: RegistryFile, id: ViewerConversationId): boolean {
  if ((file.memberships[id] ?? []).some(member => member.kind === "pipeline" || member.kind === "flow")) return false;
  const role = conversationAgentRole(file, id);
  if (role !== null) return role === "merger";
  // The launch receipt predates some conversation role projections.
  const generation = file.conversations[id]?.generations.at(-1);
  return !!generation && registryRowsMatching(file, "receipts", "conversationId", [id]).some(receipt =>
    receipt.state === "completed" && receipt.agentRole === "merger"
    && receipt.key?.engine === file.conversations[id]?.engine && receipt.key.sessionId === generation.id
    && receipt.artifactPath === generation.path);
}

/** Launch scope and any additional members selected by a live batch. */
export type LiveMergerScope = {
  conversationId: string; project: string | null; prs: string | null;
  pipelineId?: string; members?: number[];
  pullUrls?: { repository: string; number: number }[];
};

type MergerSource = { directory: string; pipeline: (id: string) => Pipeline | null };

/** Selection reads the forge before saving its file. Protect PRs named in
 * the launch inputs during that interval, keeping URLs repository-specific. */
function includeBrief(scope: LiveMergerScope, text?: string | null) {
  if (!text) return;
  for (const match of text.matchAll(/#([1-9]\d*)\b|\b([1-9]\d*)@[a-f0-9]{7,40}\b/gi)) {
    const number = Number(match[1] ?? match[2]);
    if (Number.isSafeInteger(number)) (scope.members ??= []).push(number);
  }
  for (const match of text.matchAll(/\bhttps?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\b/gi)) {
    const number = Number(match[2]);
    if (Number.isSafeInteger(number)) (scope.pullUrls ??= []).push({ repository: match[1]!.toLowerCase(), number });
  }
}

/** Unscoped mergers can discover their members after launch. Follow only
 * registered roots of this launch, as in the checkout handover census. */
function selectedMembers(directory: string, launchId: string, pipelineId: string | null): number[] {
  const filename = path.join(directory, "attempt-temp.sqlite");
  if (!fs.existsSync(filename)) return [];
  const sqlite = process.getBuiltinModule!("bun:sqlite") as typeof import("bun:sqlite");
  const db: Database = new sqlite.Database(filename, { readonly: true, strict: true });
  const members: number[] = [];
  try {
    db.exec("PRAGMA busy_timeout=0");
    const roots = db.query<{ directory: string; identity: string }, [string, string | null]>(
      "SELECT directory,identity FROM roots WHERE launchId=? AND pipelineId IS ? LIMIT 17").all(launchId, pipelineId);
    if (roots.length > 16) throw new Error("Too many merger roots");
    for (const root of roots) {
      if (path.dirname(root.directory) !== path.join(directory, "scratch")) continue;
      const stat = fs.lstatSync(root.directory, { throwIfNoEntry: false });
      if (!stat?.isDirectory() || root.identity !== `${stat.dev}:${stat.ino}`) continue;
      const batch = path.join(root.directory, "tmp", "merge-batch.json");
      const selection = batch + ".selection";
      const file = fs.existsSync(selection) ? selection : batch;
      if (!fs.existsSync(file)) continue;
      if (fs.realpathSync(file) !== file) throw new Error("Invalid merger root");
      const record = readBoundedJson(file, 1024 * 1024);
      const rows = file === selection ? record.chosen : record.rows;
      if (!Array.isArray(rows) || (file === batch && record.building)) throw new Error("Incomplete batch");
      for (const row of rows) {
        if (!Number.isSafeInteger(row?.number) || row.number < 1) throw new Error("Invalid batch member");
        members.push(row.number);
      }
    }
  } finally { db.close(); }
  return members;
}

/** Membership identifies the stage, but only the current generation's live
 * host can hold PRs. Checkout recovery itself remains standalone-only. */
export function liveMergerScopes(file: RegistryFile, source?: MergerSource): LiveMergerScope[] {
  const scopes = new Map<string, LiveMergerScope>();
  for (const entry of registryRowsMatching(file, "entries", "status", [...LIVE_CHILD_HOST_STATES])) {
    if (!LIVE_CHILD_HOST_STATES.has(entry.status)) continue;
    for (const conversation of registryConversationsForEntryKey(file, sessionKeyId(entry.key))) {
      const generation = conversation.generations.at(-1);
      if (conversation.supersededBy || generation?.id !== entry.key.sessionId) continue;
      const stage = file.memberships[conversation.id]?.find(member => member.kind === "pipeline" && member.role === "merger");
      if (!stage && !standaloneMerger(file, conversation.id)) continue;
      if (conversation.turn?.state === "terminal" && !entry.structuredHost?.activeTurnRef) continue;
      if (entry.structuredHost?.process && processIdentityStatus(entry.structuredHost.process) === "dead") continue;
      const profile = generation.launchProfile ?? entry.launchProfile;
      const params = profile?.agentMemoryRoleParams;
      const scope: LiveMergerScope = {
        conversationId: conversation.id, project: conversationProjectKey(conversation.projectOwnership, profile),
        prs: params ? String(params.prs ?? "") : null,
      };
      try {
        let launchId = entry.structuredHostOperationId;
        if (stage?.containerId) {
          scope.pipelineId = stage.containerId;
          const lane = source?.pipeline(stage.containerId);
          if (lane) {
            const attempt = lane.runs.find(run => run.stageId === stage.stageId)?.attempts
              .findLast(row => !row.historical && row.conversationId === conversation.id);
            if (lane.state === "completed" || lane.state === "closed" || attempt?.completedAt) continue;
            launchId = attempt?.launchId ?? launchId;
            scope.project = lane.project;
            const definition = attempt?.definition ?? lane.stages.find(row => row.id === stage.stageId);
            if (!scope.prs && definition?.role?.params?.prs) scope.prs = String(definition.role.params.prs);
            includeBrief(scope, lane.task);
            includeBrief(scope, lane.spec);
            includeBrief(scope, definition?.prompt);
            includeBrief(scope, attempt?.input);
          }
        }
        const launches = new Set<string>();
        if (launchId) launches.add(launchId);
        for (const receipt of registryRowsMatching(file, "receipts", "conversationId", [conversation.id])) {
          if (receipt.key?.sessionId !== generation.id || receipt.key.engine !== entry.key.engine || receipt.state === "failed") continue;
          launches.add(receipt.launchId);
          includeBrief(scope, receipt.launchDisplay?.prompt);
        }
        if (source && !scope.prs) {
          for (const id of launches) {
            const members = selectedMembers(source.directory, id, scope.pipelineId ?? null);
            if (members.length) (scope.members ??= []).push(...members);
          }
        }
        if (scope.members?.length) scope.members = [...new Set(scope.members)];
        if (scope.members?.length || scope.pullUrls?.length) scope.prs ??= "";
      } catch {
        scope.prs = null;
      }
      scopes.set(conversation.id, scope);
    }
  }
  return [...scopes.values()];
}

export function checkoutBatchState(directory: string, identity: string, branch?: string) {
  try {
    const root = fs.lstatSync(directory);
    if (!root.isDirectory() || `${root.dev}:${root.ino}` !== identity || fs.realpathSync(directory) !== directory) return null;
    const file = path.join(directory, "tmp", "merge-batch.json");
    if (fs.realpathSync(file) !== file) return null;
    const state = readBoundedJson(file, 1024 * 1024);
    if ((state.version !== 1 && state.version !== 3) || !isMergeBatchRunBranch(state.branch)
      || branch && state.branch !== branch
      || typeof state.landed !== "boolean") return null;
    const lock = fs.lstatSync(file + ".lock", { throwIfNoEntry: false });
    const finished = state.landed && !state.resolving && Array.isArray(state.rows)
      && state.rows.length > 0 && state.rows.every((row: { status?: string; detail?: string } | null) => row
        && (["needs-review", "head-moved", "culprit"].includes(row.status ?? "")
          || row.status === "merged" && ["closed", "head moved after landing; original kept open"].includes(row.detail ?? "")));
    if (!Array.isArray(state.rows) || state.resolving != null && typeof state.resolving !== "boolean") return null;
    return { branch: state.branch, locked: lock?.isDirectory() === true, finished,
      active: !state.landed || state.resolving || !finished };
  } catch { return null; }
}

function readBoundedJson(filename: string, maxBytes: number) {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const status = fs.fstatSync(fd);
    if (!status.isFile() || status.size > maxBytes) throw new Error("invalid checkout merger evidence file");
    const data = Buffer.alloc(status.size + 1);
    const length = fs.readSync(fd, data, 0, data.length, 0);
    if (length !== status.size) throw new Error("checkout merger evidence changed during read");
    return JSON.parse(data.subarray(0, length).toString("utf8"));
  } finally { fs.closeSync(fd); }
}

function hasIdentity(value: unknown): value is ProcessIdentity {
  if (!value || typeof value !== "object") return false;
  const id = value as ProcessIdentity;
  return Number.isSafeInteger(id.pid) && id.pid > 0 && typeof id.startIdentity === "string" && !!id.startIdentity
    && (id.bootEpoch == null || typeof id.bootEpoch === "string");
}

export function readCheckoutMergerCuts(directory: string, now = Date.now()): CheckoutMergerCut[] {
  try {
    const rows: unknown = readBoundedJson(path.join(directory, CHECKOUT_MERGER_CAPTURE), 512 * 1024);
    if (!Array.isArray(rows) || rows.length > CHECKOUT_MERGER_LIMIT) throw new Error("invalid checkout merger inventory");
    return rows.map((row: CheckoutMergerCut) => {
      if (!row || !/^conversation_[\w-]+$/.test(row.conversationId) || !["claude", "codex"].includes(row.engine)
        || typeof row.sessionId !== "string" || !row.sessionId || typeof row.path !== "string" || !path.isAbsolute(row.path)
        || row.turnState != null && row.turnState !== "busy" && row.turnState !== "idle"
        || !Number.isSafeInteger(row.claimEpoch) || row.claimEpoch < 1 || !hasIdentity(row.process)
        || row.writer !== null && !hasIdentity(row.writer)
        || !/^checkout-merger:[0-9a-f]{32}$/.test(row.boundary) || row.admissionProof != null && row.admissionProof !== "fresh-cut-v1"
        || typeof row.capturedAt !== "string"
        || !Number.isFinite(Date.parse(row.capturedAt)) || Date.parse(row.capturedAt) > now
        || row.batch !== null && (!row.batch || typeof row.batch.directory !== "string" || !path.isAbsolute(row.batch.directory)
          || typeof row.batch.identity !== "string" || typeof row.batch.branch !== "string")) throw new Error("invalid checkout merger row");
      return row;
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function checkoutMergerWithinWindow(cut: CheckoutMergerCut, now = Date.now()) {
  return now - Date.parse(cut.capturedAt) <= CHECKOUT_MERGER_WINDOW_MS;
}

export function checkoutMergerHostKey(cut: CheckoutMerger) {
  return sessionKeyId({ engine: cut.engine, sessionId: cut.sessionId });
}

export function checkoutMergerOperationId(cut: CheckoutMergerCut) {
  return CHECKOUT_MERGER_OPERATION_PREFIX + interruptionObligationId({
    conversationId: cut.conversationId, hostKey: checkoutMergerHostKey(cut), owner: cut.process,
    turnRef: null, boundary: cut.boundary,
  });
}

export function checkoutMergerCutForOperation(filename: string, conversationId: string, operationId: string) {
  return readCheckoutMergerCuts(path.dirname(filename)).find(cut =>
    cut.conversationId === conversationId && checkoutMergerWithinWindow(cut) && checkoutMergerOperationId(cut) === operationId);
}

export function currentCheckoutMerger(file: RegistryFile, cut: CheckoutMerger) {
  const conversation = file.conversations[cut.conversationId];
  const generation = conversation?.generations.at(-1);
  if (!conversation || conversation.engine !== cut.engine || conversation.supersededBy || conversation.migration
    || generation?.id !== cut.sessionId || generation.path !== cut.path || !standaloneMerger(file, cut.conversationId)) return null;
  const entry = file.entries[checkoutMergerHostKey(cut)];
  return entry?.artifactPath === cut.path ? entry : null;
}

const CUTOVER_STOPS = new Set(["deploy-cut", "host-checkpoint-failure", "claude-host-fault", "codex-host-fault", "structured-orphan-stop"]);

export function checkoutMergerCustody(file: RegistryFile, cut: CheckoutMerger) {
  const entry = currentCheckoutMerger(file, cut);
  if (!entry || entry.claimEpoch !== cut.claimEpoch || entry.host) return "changed";
  const process = entry.structuredHost?.process ?? entry.hostExitProcess;
  if (!process || !sameRecordedProcessIdentity(process, cut.process)) return "changed";
  const writer = entry.claimOwner && structuredClaimIdentity(entry.claimOwner);
  if (entry.claimOwner && (!writer || !cut.writer || !sameRecordedProcessIdentity(writer, cut.writer))) return "changed";
  const exit = readHostExit(cut.process);
  const saved = entry.previousHostExit;
  const stop = exit?.stop ?? (saved && sameRecordedProcessIdentity(saved.process, cut.process) ? saved.stop : null);
  if (stop && !CUTOVER_STOPS.has(stop.path)) return "stopped";
  const domain = entry.structuredHost?.signalDomain;
  const survivors = [...entry.structuredTerminationSurvivors ?? [], ...(domain && !domain.retired
    ? [domain.monitor, domain.bubblewrap, domain.init, domain.native] : [])];
  if (exit?.unavailable || [cut.process, ...(cut.writer ? [cut.writer] : []), ...survivors]
    .some(identity => processIdentityStatus(identity) !== "dead")) return "wait";
  return "ended";
}

export async function checkoutMergerTurn(cut: CheckoutMergerCut) {
  const turn = await readTranscriptCutEvidence(cut.engine, cut.path);
  const batch = cut.batch && checkoutBatchState(cut.batch.directory, cut.batch.identity, cut.batch.branch);
  if (batch?.finished) return "finished";
  if (!turn.verified || cut.batch && !batch) return "wait";
  if (turn.turn === "busy") return "interrupted";
  // An engine can close its turn by reporting the command's interruption
  // during systemd stop. The batch was locked in the pre-stop census. The
  // driver may have released its lock while unwinding an interrupted command.
  if (turn.turn === "terminal" && turn.lastWork && turn.lastWork.at >= Date.parse(cut.capturedAt)) return batch ? "interrupted" : "wait";
  return turn.turn === "terminal" ? "finished" : "wait";
}
