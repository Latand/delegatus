import fs from "node:fs";
import path from "node:path";
import type { LaunchProfile } from "@/lib/accounts/migration/contracts";
import { statePath } from "@/lib/configDir";
import { assertStateStartupMutation } from "@/lib/stateOwnership";
import { roleIsClean } from "./eligibility";
import { learnedRulesSnapshot } from "./roleStore";
import type { AgentRegistry, DurableConversationMembership, RegistryConversation } from "@/lib/agent/registry";
import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { recordMemoryDelivery, type MemoryDeliveryReceipt, type MemoryEngineStart } from "./deliveryLedger";
import { roleMemoryEnabled } from "./settings";
import { applyOperatorMemorySelector, operatorMemoryEnabled, storedOperatorRoot } from "./operatorMemory";
import { memorySelection, prepareRoleSelection, selectionCandidate, frozenSelection, selectedSnapshot, legacySelectionBypass } from "./roleSelection";
import { MEMORY_SELECTION_DEADLINE_MS, selectRoleMemory, SHADOW_BLOCK_MAX_BYTES } from "./roleSelect";
import { stateLockDeferral, waitForStateLock } from "@/lib/state/lockWait";
import { emptySelectionEvidence } from "./roleSelectionProvider";

/** Rebuild the text-free selector only after durable seat membership proves
    adoption. A stage can use a seat role name and still retain its own clean
    memory fence and selector. */
export function roleMemoryProfileForIdentity(
  profile: LaunchProfile | null | undefined,
  roleId: "orchestrator" | "maintainer" | "legatus" | null | undefined,
  project: string | null | undefined,
  designatedSeat = false,
  /** Proven from the durable record (operatorRootConversation): the selector is re-derived for Delegatus mode. */
  operatorRoot = false,
): LaunchProfile | null | undefined {
  if (profile?.startContext?.clean) return profile;
  if (profile && !roleId && !designatedSeat) {
    const next = { ...profile };
    applyOperatorMemorySelector(next, project, operatorRoot);
    return next.learnedRules === profile.learnedRules ? profile : next;
  }
  if (!profile || !roleId || !project || project === "*") return profile;
  if (!designatedSeat) return profile;
  return {
    ...profile,
    cleanMemory: false,
    learnedRules: { project, roleId },
  };
}

/** Both paths back to a surviving Codex process use the seat recorded at adoption. */
export function storedRoleMemoryProfile(profile: LaunchProfile | undefined | null, conversation: RegistryConversation | null | undefined,
  memberships: readonly DurableConversationMembership[] | undefined) {
  const role = conversation?.agentRole;
  const seat = role === "orchestrator" || role === "maintainer" || role === "legatus" ? role : null;
  const membership = memberships?.find(row => row.kind === "orchestrator" && row.role === seat);
  return roleMemoryProfileForIdentity(profile, seat, membership?.containerId ?? conversation?.projectOwnership?.project ?? profile?.project,
    !!membership, storedOperatorRoot(conversation, memberships)) ?? undefined;
}

/** Identity comes from durable membership, including resumed and migrated generations. */
export function memoryStartIdentity(registry: AgentRegistry, conversationId: string | undefined, transcriptPath?: string) {
  const id = conversationId ?? (transcriptPath ? registry.conversationForPath(transcriptPath)?.id : undefined);
  if (!id) throw Error("memory delivery requires a durable conversation identity");
  const members = registry.conversationMemberships(id as ViewerConversationId).filter(row => row.kind === "pipeline" && row.stageId && Number.isSafeInteger(row.round) && row.round! > 0);
  const member = members.length === 1 ? members[0] : undefined;
  return { conversationId: id, ...(member ? { attempt: { pipelineId: member.containerId, stageId: member.stageId!, attempt: member.round! } } : {}) };
}

type MemoryProfile = Pick<LaunchProfile, "cleanMemory" | "learnedRules" | "startContext"> & Partial<Pick<LaunchProfile, "title" | "goal">> | null | undefined;

/** The selector survives in receipts; only engine options carry its text.
 * A ledger refusal stops a start: a successfully started attempt must have evidence. */
export async function learnedRulesForLaunchProfile(profile: MemoryProfile, start?: MemoryEngineStart, onPrepared?: (receipt: MemoryDeliveryReceipt) => void) {
  return (await launchInstructions(profile, start, onPrepared)).developerInstructions;
}

/** A retained process only needs the adjacent guidance. Its original learned
 * selection and delivery record stay untouched. */
export async function retainedCodexGuidance(profile: MemoryProfile, start: MemoryEngineStart) {
  const { launchGuidance, orderGuard } = await launchInstructions(profile, start, undefined, "retained");
  return { launchGuidance, orderGuard };
}

export async function launchInstructions(profile: MemoryProfile, start?: MemoryEngineStart, onPrepared?: (receipt: MemoryDeliveryReceipt) => void, mode: "start" | "resume" | "retained" = "start") {
  const guidance = profile?.learnedRules?.roleId === "legatus" && !profile.cleanMemory && roleMemoryEnabled() ? LEGATUS_GUIDANCE : undefined;
  const maxBytes = SHADOW_BLOCK_MAX_BYTES - (guidance ? Buffer.byteLength(guidance) + 2 : 0);
  const learned = mode === "retained" ? undefined : await launchMemory(profile, start, onPrepared, maxBytes);
  // Standing orders have a separate limit and must reach a seat in full.
  const own = start?.engine === "antigravity" ? [] : profile?.startContext?.rules ?? [];
  let orders = await seatOrders(profile, start);
  // Membership survives rotation. Check the project's live designation after
  // the asynchronous read, and again before a resumed host sends the text.
  let orderGuard;
  if (orders && mode !== "start" && profile?.learnedRules && start) {
    const { orchestratorSeatSlotFor } = await import("@/lib/orchestrator/seats");
    const { project } = profile.learnedRules;
    const active = orchestratorSeatSlotFor(project).active;
    if (active?.state !== "active" || active.conversationId !== start.conversationId) orders = undefined;
    else orderGuard = {
      current() {
        const current = orchestratorSeatSlotFor(project).active;
        return current?.state === "active" && current.conversationId === active.conversationId && current.seatEpoch === active.seatEpoch;
      },
      withoutOrders: [learned, guidance, ...own].filter(Boolean).join("\n\n") || undefined,
    };
  }
  return {
    orderGuard,
    developerInstructions: [orders, learned, guidance, ...own].filter(Boolean).join("\n\n") || undefined,
    launchGuidance: [orders, guidance, ...own].filter(Boolean).join("\n\n"),
  };
}
const LEGATUS_GUIDANCE = "For each form, search_memory with the form's project and subject. Decide each form using your judgment. If a remembered rule guided the choice, cite at most one active rule you received or opened and keep the reason to one line.";

const SEAT_ROLES: ReadonlySet<string | null> = new Set(["orchestrator", "maintainer", "legatus"]);
/** The operator's orders in force, for a seat only: a pipeline stage may carry
    a seat's role name, and a clean start reads nothing. The list comes whole
    from the decisions table: no curator, selection or learned-memory switch
    has a part in it (docs/design/operator-decisions-table.md §3.9). */
async function seatOrders(profile: MemoryProfile, start?: MemoryEngineStart): Promise<string | undefined> {
  const marker = profile?.learnedRules;
  if (!marker || marker.reader === "operator" || profile.cleanMemory || start?.attempt || !SEAT_ROLES.has(marker.roleId)) return undefined;
  const { orderBlock } = await import("@/lib/decisions/orderBlock");
  try {
    const { readOrdersInForce } = await import("@/lib/decisions/orderReads");
    const orders = await waitForStateLock("operator-orders.start", () => readOrdersInForce(marker.project), { waitMs: 5_000 });
    return orderBlock(orders);
  } catch {
    // The order texts are private; the seat learns that the list is missing.
    console.warn("[operator-orders] orders unavailable at engine start; the seat is told to read them");
    return orderBlock(null);
  }
}

async function launchMemory(profile: MemoryProfile, start?: MemoryEngineStart, onPrepared?: (receipt: MemoryDeliveryReceipt) => void, maxBytes = SHADOW_BLOCK_MAX_BYTES): Promise<string | undefined> {
  const marker = profile?.learnedRules;
  const clean = profile?.cleanMemory === true || profile?.startContext?.clean === true;
  const roleOnly = Boolean(clean && profile?.startContext?.clean && profile.startContext.role
    && marker?.roleId === profile.startContext.role && !marker.reader && !start?.attempt);
  const excluded = clean && !roleOnly;
  const snapshotFor = (reader: NonNullable<typeof marker>) => learnedRulesSnapshot(reader.project, reader.roleId,
    Infinity, reader.reader, roleOnly);
  const select = () => {
    if (!marker || excluded || roleIsClean(marker.roleId) || !roleMemoryEnabled()) return undefined;
    // An operator selector reads rules only while the engines' memory is off.
    if (marker.reader === "operator" && !operatorMemoryEnabled()) return undefined;
    try { return snapshotFor(marker); }
    catch (error) {
      if (stateLockDeferral(error)) throw error;
      // Store diagnostics can contain private text; log only the cause class.
      console.warn("[role-memory] learned rules unavailable at engine start; starting without rules");
      return undefined;
    }
  };
  /* The snapshot holds every rule its reader has. Whatever could not select
     from it still delivers at most the one maximum. */
  const selected = (snapshot: ReturnType<typeof snapshotFor>, selection: Parameters<typeof selectedSnapshot>[1]) => {
    const result = selectedSnapshot(snapshot, selection, marker?.reader, maxBytes);
    // A costume contributes the selected words alone. Stage notices, role
    // instructions and the lesson footer belong to other launch types.
    if (roleOnly) {
      const words = new Map(snapshot.candidates.flatMap(scope => scope.rules.map(rule => [rule.id, rule.rule] as const)));
      result.block = result.rules.map(rule => words.get(rule.id)).join("\n");
    }
    return result;
  };
  const bounded = () => {
    const snapshot = select();
    return snapshot && selected(snapshot, { selector: "whole", scores: [], shadowIds: [] });
  };
  const record = async (selection: Parameters<typeof recordMemoryDelivery>[2]) => {
    const { block, receipt } = await recordMemoryDelivery(profile?.startContext ? { ...start!, captureContext: true } : start!, clean, selection);
    onPrepared?.(receipt);
    return block;
  };
  if (!marker || excluded || roleIsClean(marker.roleId) || !roleMemoryEnabled()) return start ? record(bounded) : bounded()?.block;
  if (!start?.attempt) {
    const snapshot = await waitForStateLock("memory.selection-snapshot", select);
    if (!snapshot) return start ? record(bounded) : undefined;
    const selection = await selectRoleMemory(snapshot.candidates, [marker.roleId, profile?.title, profile?.goal?.objective].filter(Boolean).join("\n"), { localOnly: true });
    const projected = selectedSnapshot(snapshot, selection, marker.reader, maxBytes);
    const delivery = () => {
      if (!roleMemoryEnabled() || (marker.reader === "operator" && !operatorMemoryEnabled())) return undefined;
      // Selection can take long enough for the operator to withdraw a rule.
      // Revalidate ranked lines by exact text. selectedSnapshot also reserves
      // the current always-on set, including promotions since scoring.
      const current = snapshotFor(marker);
      const eligible = new Set(current.rules.map(rule => `${rule.id}:${rule.hash}`));
      const survivingIds = new Set(projected.rules.filter(rule => eligible.has(`${rule.id}:${rule.hash}`)).map(rule => rule.id));
      const validated = selected(current, { ...selection, shadowIds: selection.shadowIds.filter(id => survivingIds.has(id)) });
      return { ...validated, reason: selection.reason, shadowIds: selection.selector === "whole" ? [] : validated.rules.map(rule => rule.id), evidence: selection.evidence };
    };
    return start ? record(delivery) : delivery()?.block;
  }
  await prepareRoleSelection();
  const saved = await waitForStateLock("memory.selection-read", () => memorySelection(start.attempt!));
  const existing = saved && !legacySelectionBypass(saved) ? saved : null;
  const snapshot = existing ? undefined : await waitForStateLock("memory.selection-snapshot", select);
  if (!existing && !snapshot) return record(bounded);
  const candidate = existing ?? selectionCandidate(start.attempt, snapshot!);
  if (!existing && snapshot) {
    const started = performance.now();
    const deadline = started + MEMORY_SELECTION_DEADLINE_MS;
    try {
      const { findPipelineRecord } = await import("@/lib/pipelines/store");
      const pipeline = await waitForStateLock("memory.selection-brief", () => findPipelineRecord(start.attempt!.pipelineId), { waitMs: Math.max(0, deadline - performance.now()) });
      const stage = pipeline?.stages.find(stage => stage.id === start.attempt!.stageId);
      const brief = [pipeline?.task?.slice(0, 2000), pipeline?.spec?.slice(0, 8000), stage?.prompt?.slice(0, 3000)].filter(Boolean).join("\n");
      const preparationMs = Math.max(0, performance.now() - started);
      const selection = await selectRoleMemory(snapshot.candidates, brief, { localOnly: true, timeoutMs: Math.max(0, deadline - performance.now()) });
      if (selection.evidence) {
        selection.evidence.timings.unshift(["brief", preparationMs]);
        selection.evidence.latencyMs += preparationMs;
      }
      const projected = selectedSnapshot(snapshot, selection, marker.reader, maxBytes);
      Object.assign(candidate, selection, { block: projected.block, entries: projected.entries, scores: projected.scores, mode: selection.selector, shadow: false });
    } catch {
      const elapsed = Math.max(0, performance.now() - started);
      const evidence = { ...emptySelectionEvidence("brief", elapsed), provider: "local", model: "bm25" };
      evidence.timings.push(["brief", elapsed]);
      const fallback = await selectRoleMemory(snapshot.candidates, marker.roleId ?? "agent", { localOnly: true, timeoutMs: Math.max(0, MEMORY_SELECTION_DEADLINE_MS - elapsed) });
      const projected = selectedSnapshot(snapshot, fallback, marker.reader, maxBytes);
      Object.assign(candidate, fallback, { block: projected.block, entries: projected.entries, scores: projected.scores, mode: fallback.selector, shadow: false,
        reason: `${elapsed >= MEMORY_SELECTION_DEADLINE_MS ? "brief-timeout" : "brief-error"},${fallback.reason}`, evidence });
    }
  }
  return record(() => {
    if (!roleMemoryEnabled()) return undefined;
    return frozenSelection(candidate, snapshot, maxBytes);
  });
}

/** Retire old pointer files only at activation by the state owner. */
export function sweepOldLearnedRulesFiles(now = Date.now()): void {
  const directory = statePath("role-memory", "launch");
  assertStateStartupMutation(directory, "retire learned-rule launch files");
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^learned-rules-[a-f0-9]{64}\.md$/.test(entry.name)) continue;
    const file = path.join(directory, entry.name);
    if (now - fs.lstatSync(file).mtimeMs > 24 * 60 * 60 * 1000) fs.unlinkSync(file);
  }
  if (!fs.readdirSync(directory).length) fs.rmdirSync(directory);
}
