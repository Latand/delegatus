import fs from "node:fs";
import path from "node:path";
import type { LaunchProfile, ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { statePath } from "@/lib/configDir";
import { assertStateStartupMutation } from "@/lib/stateOwnership";
import { roleIsClean } from "./eligibility";
import { learnedRulesSnapshot } from "./roleStore";
import type { AgentRegistry, DurableConversationMembership, RegistryConversation } from "@/lib/agent/registry";
import { confirmMemoryDelivery, recordMemoryDelivery, type MemoryDeliveryReceipt, type MemoryEngineStart } from "./deliveryLedger";
import { roleMemoryEnabled } from "./settings";
import { applyOperatorMemorySelector, operatorMemoryEnabled, storedOperatorRoot } from "./operatorMemory";
import { prepareRoleSelection, fullAttemptSelection, selectedSnapshot } from "./roleSelection";
import { selectRoleMemory, SHADOW_BLOCK_MAX_BYTES } from "./roleSelect";
import { stateLockDeferral, waitForStateLock } from "@/lib/state/lockWait";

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

/** Boot, explicit recovery and account succession share the same identity proof. */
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
type Prepared = (receipt: MemoryDeliveryReceipt) => void;

export async function learnedRulesForLaunchProfile(profile: MemoryProfile, start?: MemoryEngineStart, onPrepared?: Prepared) {
  return (await launchInstructions(profile, start, onPrepared)).developerInstructions;
}

/** Keep the exact learned section separate from standing orders and launch guidance.
 * A retained socket has no new native account prompt to capture or replace. */
export async function codexLaunchMemory(profile: MemoryProfile, start: MemoryEngineStart, onPrepared?: Prepared, retained = false) {
  let receipt: MemoryDeliveryReceipt | undefined;
  const prepared = (value: MemoryDeliveryReceipt) => { receipt = value; onPrepared?.(value); };
  if (retained && (!roleMemoryEnabled() || !profile?.learnedRules || profile.cleanMemory || profile.startContext?.clean)) {
    return { roleMemoryBlock: null };
  }
  const instructions = retained
    ? { roleMemoryBlock: await launchMemory(profile, { ...start, nativeMemoryEnabled: false }, prepared) || null }
    : await launchInstructions(profile, start, prepared);
  return { ...instructions, onRoleMemoryObserved: () => confirmMemoryDelivery(receipt) };
}

async function launchInstructions(profile: MemoryProfile, start?: MemoryEngineStart, onPrepared?: Prepared) {
  const guidance = profile?.learnedRules?.roleId === "legatus" && !profile.cleanMemory && roleMemoryEnabled() ? LEGATUS_GUIDANCE : undefined;
  const learned = await launchMemory(profile, start, onPrepared);
  // Standing orders have a separate limit and must reach a seat in full.
  const own = start?.engine === "antigravity" ? [] : profile?.startContext?.rules ?? [];
  const developerInstructions = [await seatOrders(profile, start), learned, guidance, ...own].filter(Boolean).join("\n\n") || undefined;
  return { developerInstructions, roleMemoryBlock: learned || null };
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

export const FULL_ROLE_MEMORY_BYTES = 256 * 1024;
function checkBlock(block: string | undefined) {
  if (block && Buffer.byteLength(block) > FULL_ROLE_MEMORY_BYTES) {
    throw Error(`The complete learned rules exceed ${FULL_ROLE_MEMORY_BYTES} UTF-8 bytes. Reduce the active set before launching.`);
  }
}

async function launchMemory(profile: MemoryProfile, start?: MemoryEngineStart, onPrepared?: Prepared): Promise<string | undefined> {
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
      // An eligible agent must receive its complete set. Store diagnostics
      // can contain private text, so give the caller a safe failure reason.
      if (!marker.reader && !roleOnly) throw Error("The complete learned rules could not be read. Restore the memory store and retry the launch.");
      console.warn("[role-memory] learned rules unavailable at engine start; starting without rules");
      return undefined;
    }
  };
  // Only the operator's own conversation and explicitly clean role costumes
  // keep a bounded selection. Agent launches read their complete active scopes.
  const selected = (snapshot: ReturnType<typeof snapshotFor>, selection: Parameters<typeof selectedSnapshot>[1]) => {
    const result = selectedSnapshot(snapshot, selection, marker?.reader, SHADOW_BLOCK_MAX_BYTES);
    // A costume contributes the selected words alone. Stage notices, role
    // instructions and the lesson footer belong to other launch types.
    if (roleOnly) {
      const words = new Map(snapshot.candidates.flatMap(scope => scope.rules.map(rule => [rule.id, rule.rule] as const)));
      result.block = result.rules.map(rule => words.get(rule.id)).join("\n");
    }
    return result;
  };
  const record = async (selection: Parameters<typeof recordMemoryDelivery>[2], options?: { waitMs: number }) => {
    const { block, receipt } = await recordMemoryDelivery(profile?.startContext ? { ...start!, captureContext: true } : start!, clean, () => {
      const current = selection();
      checkBlock(current?.block);
      return current;
    }, options);
    onPrepared?.(receipt);
    return block;
  };
  // A start admitted without rules stays empty even if the switch changes
  // while its delivery receipt waits for the writer.
  if (!marker || excluded || roleIsClean(marker.roleId) || !roleMemoryEnabled()) {
    if (!start) return undefined;
    if (start.engine === "codex" && start.resume && !start.attempt) {
      // An unavailable ledger cannot establish previous use. The host still
      // checks native history and requires proof of a known withdrawal.
      try { return await record(() => undefined, { waitMs: 0 }); }
      catch {
        console.warn("[role-memory] Empty Codex resume could not record preparation. Delivery remains unconfirmed.");
        return undefined;
      }
    }
    return record(() => undefined);
  }
  const fullSnapshot = () => {
    const snapshot = select();
    // Reject before the attempt writer can freeze an undeliverable block.
    checkBlock(snapshot?.block);
    return snapshot;
  };
  if (!start?.attempt && !marker.reader && !roleOnly) {
    // Read once at ledger admission. No time spent scoring a generic seat
    // title, and no asynchronous gap between the active set and its receipt.
    const full = () => {
      const snapshot = fullSnapshot();
      return snapshot && { ...snapshot, reason: "all-active" };
    };
    return start ? record(full) : (await waitForStateLock("memory.selection-snapshot", full))?.block;
  }
  if (!start?.attempt) {
    const snapshot = await waitForStateLock("memory.selection-snapshot", select);
    if (!snapshot) return start ? record(() => undefined) : undefined;
    const selection = await selectRoleMemory(snapshot.candidates, [marker.roleId, profile?.title, profile?.goal?.objective].filter(Boolean).join("\n"), { localOnly: true });
    const projected = selectedSnapshot(snapshot, selection, marker.reader, SHADOW_BLOCK_MAX_BYTES);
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
  const attempt = start.attempt;
  await prepareRoleSelection();
  return record(() => roleMemoryEnabled() ? fullAttemptSelection(attempt, fullSnapshot) : undefined);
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
