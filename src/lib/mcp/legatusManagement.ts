import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { agentRegistry } from "@/lib/agent/registry";
import { legatusGrant, type LegatusCaller } from "@/lib/orchestrator/legatusAuthority";
import { beginLegatusChange, finishLegatusChange, legatusChangeId, legatusChangeView, legatusRequestDigest, legatusUndoState, type LegatusChangeEnd } from "@/lib/orchestrator/legatusChanges";
import { currentLegatusExecution, LegatusRefusal, withLegatusExecution, type LegatusChangeNote } from "@/lib/orchestrator/legatusExecution";
import { changedState, readLegatusSubject, settingAreaIsProject, type LegatusSettingArea, type LegatusState, type LegatusSubject } from "@/lib/orchestrator/legatusSubjects";
import { ensureLegatusWorkDirectory } from "@/lib/orchestrator/legatusWork";
import { canonicalProject } from "@/lib/projects/aliases";
import { projectForCwd } from "@/lib/scanner/describe";
import { taskSelectionSource } from "@/lib/tasks/store";
import { loadPipelines } from "@/lib/pipelines/store";
import { LEGATUS_ONLY_TOOLS, mcpSpawnAttemptId, type LegatusManagedTool } from "./legatusTools";
import { McpDispatchNotExecutedError, McpDispatchUncertainError, McpToolRefusal, type McpToolArgs, type McpToolCallContext, type McpToolPayload, type McpToolResult } from "./server";

/*
 * Legatus's standing authority at the MCP door
 * (docs/design/legatus/authority.md). A managed write needs one sentence of
 * reason and no further permission: the door proves the live grant, the
 * binding records the change around its effect.
 */

const named = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim() : null;
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

const taskProject = (id: string | null) => id ? taskSelectionSource()?.read(id)?.project ?? null : null;
const laneProject = (id: string | null) => id ? loadPipelines().find(row => row.id === id)?.project ?? null : null;
function conversationProject(id: string | null): string | null {
  const row = id ? agentRegistry().conversation(id as `conversation_${string}`) : null;
  return conversationProjectKey(row?.projectOwnership, row?.generations.at(-1)?.launchProfile);
}
const cwdProject = (cwd: string | null) => { try { return cwd ? projectForCwd(cwd) : null; } catch { return null; } };

interface ManagedWrite { action: string | null; subject: LegatusSubject; project: () => string | null }
type Describe = (args: McpToolArgs) => ManagedWrite | null;
const CALL: LegatusSubject = { kind: "call" };
const none = () => null;

/** The writes this authority covers. Each entry answers null for a read. */
const MANAGED: Record<LegatusManagedTool, Describe> = {
  create_task: args => ({ action: "create", subject: CALL, project: () => named(args.project) }),
  update_task: args => args.refine !== undefined || !named(args.taskId) ? null
    : { action: "update", subject: { kind: "task", id: named(args.taskId)! }, project: () => taskProject(named(args.taskId)) },
  create_pipeline: args => ({ action: "create", subject: CALL, project: () => named(args.project) ?? cwdProject(named(args.repoDir)) }),
  pipeline_action: args => args.action === "preview-legacy-review" || !named(args.pipelineId) ? null
    : { action: named(args.action), subject: { kind: "pipeline", id: named(args.pipelineId)! }, project: () => laneProject(named(args.pipelineId)) },
  link_task_to_pipeline: args => ({ action: "link", subject: CALL, project: () => laneProject(named(args.pipelineId)) }),
  // Named by the launch it reserves, so an interrupted call is settled from that launch's receipt.
  spawn_agent: args => args.recoveryOnly === true ? null : { action: "spawn", subject: { kind: "launch", id: mcpSpawnAttemptId(String(args.clientRequestId)) }, project: () => cwdProject(named(args.cwd)) },
  conversation_action: args => ({ action: named(args.action), subject: named(args.conversationId) ? { kind: "agent", id: named(args.conversationId)! } : CALL,
    project: () => conversationProject(named(args.conversationId)) }),
  conversation_migration: args => ({ action: named(args.action), subject: named(args.conversationId) ? { kind: "agent", id: named(args.conversationId)! } : CALL,
    project: () => conversationProject(named(args.conversationId)) }),
  // Without a target it reads what waits; an unconfirmed delivery is its recipient's to acknowledge.
  dismiss_attention: args => {
    const target = record(args.target);
    return args.target === undefined || target.kind === "unconfirmed-delivery" ? null : { action: args.undo === true ? "undo-dismissal" : "dismiss", subject: CALL,
      project: () => laneProject(named(target.pipelineId)) ?? taskProject(named(target.taskId)) ?? conversationProject(named(target.conversationId)) };
  },
  seat_tick_settings: args => named(args.project) && Object.keys(args).some(key => !["project", "clientRequestId", "verbose", "full", "compact", "includeHints"].includes(key))
    ? { action: "set", subject: { kind: "seat-tick", project: canonicalProject(named(args.project)!) }, project: () => named(args.project) } : null,
  role_presets: args => {
    if (args.workerLimit !== undefined) {
      const project = named(record(args.workerLimit).project);
      return { action: "worker-limit", subject: { kind: "worker-limit", ...(project ? { project: canonicalProject(project) } : {}) }, project: () => project };
    }
    const project = named(args.project);
    return args.overrides === undefined ? null
      : { action: "roles", subject: { kind: "roles", ...(project ? { project: canonicalProject(project) } : {}) }, project: () => project };
  },
  auto_updates: args => args.enabled === undefined ? null : { action: "switch", subject: { kind: "updates" }, project: none },
  codex_cloud_environment: args => args.action !== "set" || !named(args.project) || !named(args.accountId) ? null
    : { action: "set", subject: { kind: "cloud-environment", project: canonicalProject(named(args.project)!), accountId: named(args.accountId)! }, project: () => named(args.project) },
  account_project_binding: args => {
    const engine = args.engine, accountId = named(args.accountId), project = named(args.project);
    return !["add", "remove", "set-fallback"].includes(String(args.action)) || !accountId || !project || engine !== "claude" && engine !== "codex" ? null
      : { action: String(args.action), subject: { kind: "account-binding", engine, accountId, project: canonicalProject(project) }, project: () => project };
  },
  manage_accounts: args => {
    const engine = args.engine, accountId = named(args.accountId);
    const write = (subject: LegatusSubject): ManagedWrite => ({ action: String(args.action), subject, project: none });
    switch (args.action) {
      case "select": return engine === "claude" || engine === "codex" || engine === "copilot" ? write({ kind: "account-selection", engine }) : null;
      case "remove-from-use": case "return-to-use": return accountId && (engine === "claude" || engine === "codex") ? write({ kind: "account", engine, accountId }) : null;
      case "spend-credits": return accountId ? write({ kind: "account", engine: "codex", accountId }) : null;
      case "reset-limit": return accountId ? write({ kind: "reset-credit", accountId }) : null;
      case "auto-switching": return write({ kind: "account-policy" });
      default: return null;
    }
  },
  manage_settings: args => {
    if (args.action !== "set") return null;
    const area = args.area as LegatusSettingArea, project = settingAreaIsProject(area) ? named(args.project) : null;
    return { action: area, subject: { kind: "setting", area, ...(project ? { project: canonicalProject(project) } : {}) }, project: () => project };
  },
  legatus_changes: args => args.action === "undo" ? { action: "undo", subject: CALL, project: none } : null,
};
/** Settings of the whole installation and its accounts, closed to a Legatus that acts for one member. */
const INSTALLATION_WIDE: ReadonlySet<string> = new Set(["updates", "account-selection", "account", "account-policy", "account-binding", "reset-credit"]);
const installationWide = (subject: LegatusSubject) => INSTALLATION_WIDE.has(subject.kind)
  || (subject.kind === "setting" || subject.kind === "roles" || subject.kind === "worker-limit") && !subject.project;

export const legatusManagedWrite = (tool: string, args: McpToolArgs): ManagedWrite | null => MANAGED[tool as LegatusManagedTool]?.(args) ?? null;

const refusal = (tool: string, args: McpToolArgs, code: string, error: string): McpToolResult => ({ ok: false, toolName: tool,
  clientRequestId: typeof args.clientRequestId === "string" ? args.clientRequestId : null, replayed: false, code, error, retryable: false, details: { code, retryable: false } });

/**
 * Runs one call under the caller's live grant when it holds one. A call that
 * claims the authority with `managementReason` and holds none is refused
 * before anything else is read, so a retry after a rotation, a revocation or
 * the switch cannot fall back to another right.
 */
export async function callOnLegatusAuthority(
  tool: string, input: McpToolArgs, context: McpToolCallContext | undefined, caller: () => LegatusCaller,
  call: (args: McpToolArgs, context: McpToolCallContext | undefined) => Promise<McpToolResult>, lookup?: Parameters<typeof legatusGrant>[2],
): Promise<McpToolResult> {
  const { managementReason, ...args } = input;
  const managed = legatusManagedWrite(tool, args);
  const only = LEGATUS_ONLY_TOOLS.has(tool);
  if (!managed && !only && managementReason === undefined) return call(input, context);
  const reason = named(managementReason);
  try {
    const grant = legatusGrant(caller, reason ?? "", lookup);
    if (!grant) {
      return only || reason ? refusal(tool, args, "legatus_authority_ended", "Only the current Legatus seat acts on its standing authority, and only while Legatus is switched on. Nothing was done.")
        : await call(args, context);
    }
    if (!managed) return await withLegatusExecution(grant, () => call(args, context));
    if (!reason) return refusal(tool, args, "management_reason_required", "Say why in managementReason: one sentence, kept with the change for the operator and the project's seat. Nothing was done.");
    if (installationWide(managed.subject)) grant.installation();
    // A helper for work of no project runs in Legatus's own folder.
    if (tool === "spawn_agent" && !named(args.cwd)) { grant.installation(); args.cwd = ensureLegatusWorkDirectory(grant.designation.project); }
    return await withLegatusExecution(grant, () => call(args, { ...context, assertCaller: () => { context?.assertCaller?.(); grant.assert(); } }));
  } catch (error) {
    if (error instanceof LegatusRefusal) return refusal(tool, args, error.code, error.message);
    throw error;
  }
}

/** What the finished call named, when its arguments could not. */
function settledSubject(tool: string, args: McpToolArgs, payload: McpToolPayload): LegatusChangeNote {
  const pipeline = named(payload.pipelineId) ?? named(record(payload.pipeline).id) ?? (tool === "create_pipeline" ? named(payload.id) : null);
  if (tool === "create_pipeline" && pipeline) return { subject: { kind: "pipeline", id: pipeline }, before: null, project: laneProject(pipeline) };
  if (tool === "spawn_agent" && named(payload.launchId)) return { subject: { kind: "launch", id: named(payload.launchId)! }, project: conversationProject(named(payload.conversationId)) ?? cwdProject(named(args.cwd)) };
  return {};
}

const failedPayload = (payload: McpToolPayload) => payload.state === "failed" || payload.state === "conflict" || payload.outcome === "failed";
/** Bounded ids and states of the answer, for the log; the full answer is the tool's own receipt. */
function outcomeText(payload: McpToolPayload): string {
  const kept = ["taskId", "pipelineId", "conversationId", "launchId", "operationId", "state", "outcome", "action", "changed", "enabled"].flatMap(key =>
    ["string", "boolean", "number"].includes(typeof payload[key]) ? [`${key}: ${String(payload[key])}`] : []);
  return kept.join(", ") || "done";
}

/** How a thrown call ended. Only proof that nothing ran settles it as refused. */
function failedEnd(error: unknown, subject: LegatusSubject, before: LegatusState | null, note: LegatusChangeNote): LegatusChangeEnd {
  const outcome = error instanceof Error ? error.message : String(error);
  // A server error names no outcome: the writer may have failed after its write.
  if (error instanceof McpToolRefusal && Number(error.details.status) >= 500) return { phase: "unknown", outcome, note };
  if (error instanceof LegatusRefusal || error instanceof McpDispatchNotExecutedError
    || error instanceof McpToolRefusal && !(error instanceof McpDispatchUncertainError)) return { phase: "refused", outcome };
  if (error instanceof McpDispatchUncertainError || subject.kind === "call" || subject.kind === "agent" || subject.kind === "launch" || subject.kind === "reset-credit" || "after" in note) return { phase: "unknown", outcome, note };
  const moved = changedState(before, readLegatusSubject(subject));
  return Object.keys(moved.after ?? moved.before ?? {}).length ? { phase: "unknown", outcome, note } : { phase: "refused", outcome };
}

/** Records one admitted call around its effect. A call without a grant passes through. */
export async function recordLegatusCall(tool: string, args: McpToolArgs, run: () => Promise<McpToolPayload> | McpToolPayload): Promise<McpToolPayload> {
  const grant = currentLegatusExecution();
  const managed = grant && !grant.change ? legatusManagedWrite(tool, args) : null;
  if (!grant || !managed) return run();
  const conversationId = grant.designation.conversationId;
  const { clientRequestId, recoveryOnly: _recovery, ...request } = args;
  let start: Awaited<ReturnType<typeof beginLegatusChange>>;
  try {
    start = await beginLegatusChange(grant, { id: legatusChangeId(conversationId, tool, String(clientRequestId)), tool, action: managed.action, project: managed.project(),
      subject: managed.subject, requestDigest: legatusRequestDigest(tool, request), ...(tool === "legatus_changes" ? { undoes: String(args.changeId) } : {}) });
  } catch (error) {
    if (error instanceof LegatusRefusal) throw new McpToolRefusal(error.message, { code: error.code, retryable: false });
    throw error;
  }
  if (start.state === "settled") {
    // The other tools answer a repeat from their own durable record.
    return LEGATUS_ONLY_TOOLS.has(tool) ? { change: legatusChangeView(start.change), alreadyDone: true } : withLegatusExecution({ ...grant }, async () => run());
  }
  const { id, token, before } = start;
  let note: LegatusChangeNote = {};
  const settle = (end: LegatusChangeEnd) => finishLegatusChange(id, token, end).catch(error => {
    // The effect stands either way; the open row is settled by reconciliation.
    console.error("[legatus] a change could not be settled yet", error instanceof Error ? error.message : String(error));
    return null;
  });
  try {
    const payload = await withLegatusExecution({ ...grant, change: { id, token, note: value => { note = { ...note, ...value }; } } }, async () => run());
    const settled = await settle({ phase: failedPayload(payload) ? "refused" : "accepted", outcome: outcomeText(payload), note: { ...settledSubject(tool, args, payload), ...note } });
    return { ...payload, legatusChange: { id, ...(settled ? { undo: legatusUndoState(settled) } : {}) } };
  } catch (error) {
    await settle(failedEnd(error, managed.subject, before, note));
    if (error instanceof LegatusRefusal) throw new McpToolRefusal(error.message, { code: error.code, retryable: false });
    throw error;
  }
}
