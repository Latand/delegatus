import type { AttentionCallerAuthority } from "@/lib/attention/callerAuthority";

import type { McpToolArgs, McpToolName } from "./server";

/**
 * B+ tool policy: the full Viewer MCP surface is present and callable in EVERY
 * agent session. Role, seat and root classification decide NOTHING about
 * availability — the era in which the voice gateway was held to a three-tool
 * allowlist, `bridge_report` was manager-only, and an unidentified caller lost
 * the surface entirely is over, deliberately: it cost the operator the ability
 * to focus a session through the Viewer at all when identity resolution had
 * nothing to say.
 *
 * What identity still decides — and these are OPERATION contracts, not
 * availability gates:
 *
 *  - ORIGIN LABELING. Every `bridge_report` row carries a server-derived origin
 *    (`@/lib/bridge/types`), so a non-orchestrator report is visibly attributed
 *    and can never impersonate the manager's voice. That happens in the
 *    binding, from the same identity resolved here.
 *  - DEPLOY EXECUTION. The designated orchestrator seat, or a deployer launch
 *    holding a live deploy grant for the approved SHA
 *    (docs/design/deployer-deploy-grant.md), executes `deploy_exact_sha`; that
 *    authority is derived and refused in the deploy binding itself, from the
 *    same server-attributed identity chain.
 *  - BOARD ARCHIVING. `conversation_action archive|unarchive` is admitted only
 *    for the operator root and a durably designated orchestrator seat. The
 *    action retains conversation_action's existing cross-project reach.
 *
 *  - MAINTENANCE WRITES. A durably recorded maintainer writes task metadata
 *    and inert voice-tool proposals. Its boundary refuses other mutations.
 *  - REPORTER WRITES. An issue reporter reads evidence and stores a scrubbed
 *    issue preview; every agent may also propose voice tools without executing them.
 *
 *  - REPLACED SEATS. A seat whose revocation is recorded changes nothing: it
 *    reads, hands off to its successor and may repeat the rotation that
 *    replaced it (#5490, #1509).
 *
 * The exact-SHA deploy contract, idempotency keys, typed-target validation,
 * receipts and redaction are all enforced in their own layers and are
 * untouched by this policy.
 */

export const HEALTH_PROBE_ALLOWED_TOOLS: readonly McpToolName[] = [
  "board_snapshot",
  "deployment_status",
];

const HEALTH_PROBE_TOOL_SET: ReadonlySet<string> = new Set(HEALTH_PROBE_ALLOWED_TOOLS);

/** Where the designated orchestrator currently sits. `seats` are the
    operator-selected per-project designations, VALIDATED before they get here
    (`@/lib/orchestrator/authority` fails closed on conflicting, revoked,
    superseded, unknown and cross-project identities). */
export interface ManagerTarget {
  conversationId: string | null;
  path: string | null;
  seats?: readonly { conversationId: string; path: string | null }[];
}

function managerMatchesConversation(manager: ManagerTarget | null, conversationId: string): boolean {
  if (!manager) return false;
  if (manager.conversationId != null && manager.conversationId === conversationId) return true;
  return (manager.seats ?? []).some((seat) => seat.conversationId === conversationId);
}

export type McpCallerIdentity =
  /** A single-use admission minted and redeemed by the runtime host. This
      identity can exercise only the two reads that gate an exact deployment —
      it is a probe credential, not an agent session, so B+ item 1 does not
      apply to it. */
  | { kind: "health-probe" }
  /** The voice gateway (root) or a caller the registry could not name. Holds
      the full surface; the kind exists for labeling, not for availability. */
  | { kind: "restricted"; reason: "gateway" | "unidentified" }
  /** Positively identified as an agent conversation. `manager` means the
      durable designation names this conversation. */
  | { kind: "unrestricted"; reason: "manager" | "worker" };

export type McpToolVerdict =
  | { allowed: true }
  | { allowed: false; code: "tool_not_permitted" | "maintainer_tool_refused" | "issue_reporter_write_refused" | "curator_write_refused" | "orchestrator_seat_revoked"; error: string; retryable?: false }
  | { allowed: false; code: "orchestrator_seat_authority_unavailable"; error: string; retryable: true };

const ALLOWED: McpToolVerdict = { allowed: true };

/** Agent availability checks that actually consume caller authority. Health
 * probes have a separate credential-scoped allowlist for every call. */
export function mcpToolNeedsCallerIdentity(toolName: McpToolName, args: McpToolArgs): boolean {
  return (toolName === "conversation_action" && (args.action === "archive" || args.action === "unarchive"))
    || (toolName === "backfill_worktree_projects" && args.dryRun === false);
}

/**
 * Who is calling, from evidence the caller cannot restate.
 *
 * MANAGER AUTHORITY COMES FROM THE DURABLE DESIGNATION, NEVER FROM A ROLE
 * STRING: `role` is stamped on a launch profile, so anything launched as
 * "orchestrator" could claim it. The designation record and the validated
 * seats are the only statement of which conversation is the manager, and
 * matching them is the only way to be one. This classification labels; it does
 * not gate availability.
 */
export function mcpCallerIdentity(
  authority: AttentionCallerAuthority,
  manager: ManagerTarget | null = null,
): McpCallerIdentity {
  if (authority.kind === "root") return { kind: "restricted", reason: "gateway" };
  if (authority.kind === "unidentified") return { kind: "restricted", reason: "unidentified" };
  const isManager = managerMatchesConversation(manager, authority.conversationId);
  return { kind: "unrestricted", reason: isManager ? "manager" : "worker" };
}

/**
 * Whether this call is permitted. Agent sessions retain the full surface;
 * archive execution additionally requires the operator root or a designated
 * orchestrator identity. The health-probe credential remains bounded to its
 * two reads. Refusals carry a code the MCP failure envelope surfaces verbatim.
 */
export function permitMcpTool(
  identity: McpCallerIdentity,
  toolName: McpToolName,
  args: McpToolArgs = {},
): McpToolVerdict {
  if (identity.kind === "health-probe") {
    return HEALTH_PROBE_TOOL_SET.has(toolName)
      ? ALLOWED
      : {
        allowed: false,
        code: "tool_not_permitted",
        error: `${toolName} is outside the managed MCP health-probe surface.`,
      };
  }
  if (mcpToolNeedsCallerIdentity(toolName, args)) {
    const authorized = identity.kind === "unrestricted" && identity.reason === "manager"
      || identity.kind === "restricted" && identity.reason === "gateway";
    if (!authorized) {
      return {
        allowed: false,
        code: "tool_not_permitted",
        error: toolName === "backfill_worktree_projects"
          ? "worktree recovery apply requires the operator root or a designated orchestrator seat"
          : "conversation archive actions require the operator root or a designated orchestrator seat",
      };
    }
  }
  return ALLOWED;
}

/**
 * Who may ask for the operator's attention (#873 review, finding 1).
 *
 * `request_attention` puts a notice in front of the operator the moment it is
 * called; it never moves their view. That is an OPERATION contract in the B+ sense (like deploy
 * execution above), not a tool-availability gate: the tool stays on every
 * session's surface, and the binding itself refuses executions the durable
 * identity does not entitle.
 *
 * Entitled: the operator's own root/gateway session, and the validated
 * designated orchestrator seat for the project the target lives in. Refused,
 * with nothing written and nothing shown: unidentified callers, ordinary
 * workers, and an orchestrator whose seat names a DIFFERENT project than the
 * target (cross-project). Revoked, superseded and unknown identities never
 * appear in the validated seat list at all (`@/lib/orchestrator/authority`
 * fails closed), so they refuse as workers here. Server-attributed authority
 * only — nothing the caller says participates.
 */
export type AttentionHandoffVerdict =
  | { allowed: true; via: "root" | "orchestrator" }
  | { allowed: false; refusedAs: "unidentified" | "worker" | "cross-project"; error: string };

/**
 * One decision, callable in two phases: `targetProject: null` settles the
 * identity half before the binding reads anything (an unauthorized caller
 * learns nothing about the board from target-resolution errors), and the
 * project half runs once the target has named its project.
 */
export function permitAttentionHandoff(
  authority: AttentionCallerAuthority,
  seats: readonly { conversationId: string; project: string | null }[],
  targetProject: string | null,
): AttentionHandoffVerdict {
  if (authority.kind === "root") return { allowed: true, via: "root" };
  if (authority.kind === "unidentified") {
    return {
      allowed: false,
      refusedAs: "unidentified",
      error: "request_attention puts a notice in front of the operator, and no durable evidence names this caller; only the root session or the designated orchestrator may raise one",
    };
  }
  const held = seats.filter((seat) => seat.conversationId === authority.conversationId);
  if (held.length === 0) {
    return {
      allowed: false,
      refusedAs: "worker",
      error: "request_attention puts a notice in front of the operator; a worker session may not raise one — signal the orchestrator or the root session instead",
    };
  }
  /* A seat with no recorded project is the legacy single-instance designation:
     the operator named one manager for the whole machine, so it is not a
     cross-project claim to refuse. */
  if (targetProject === null || held.some((seat) => seat.project === null || seat.project === targetProject)) {
    return { allowed: true, via: "orchestrator" };
  }
  return {
    allowed: false,
    refusedAs: "cross-project",
    /* Both keys, so a refusal is diagnosable from its own text (#1874): the
       one report that motivated this was a seat under a plain name and a
       target under its repository identity. */
    error: `this orchestrator seat is designated for ${[...new Set(held.map((seat) => seat.project))].join(", ")}, and the target belongs to ${targetProject}; re-designate or target your own project`,
  };
}

/**
 * Who may clear a needs-you flag off the operator's board
 * (docs/design/needs-attention.md §5).
 *
 * `dismiss_attention` changes what the operator is told needs them, so it is
 * entitled exactly as `request_attention` is: the operator's own root/gateway
 * session, and the validated orchestrator seat of the project the target lives
 * in. A worker is refused with nothing written, which is what keeps a stage
 * agent from clearing its own question off the operator's board. The same two
 * phases: identity first, the project once the target has named one.
 */
export function permitAttentionDismissal(
  authority: AttentionCallerAuthority,
  seats: readonly { conversationId: string; project: string | null }[],
  targetProject: string | null,
): AttentionHandoffVerdict {
  const verdict = permitAttentionHandoff(authority, seats, targetProject);
  if (verdict.allowed) return verdict;
  const error = verdict.refusedAs === "unidentified"
    ? "dismiss_attention clears what the operator is told needs them, and no durable evidence names this caller; only the root session or the designated orchestrator may clear it"
    : verdict.refusedAs === "worker"
      ? "dismiss_attention clears what the operator is told needs them; a worker session may not clear it — signal the orchestrator or the root session instead"
      : verdict.error;
  return { ...verdict, error };
}

/** The shape {@link import("./server").createMcpToolService} consults. Kept
    narrow so the service does not depend on how an identity was resolved. */
export interface McpToolPolicy {
  permit(toolName: McpToolName, args: McpToolArgs): McpToolVerdict;
}

/** Bind an identity resolver into a policy. Resolved per call, not captured: a
    designation change mid-session must take effect without restarting the MCP
    server. */
export function mcpToolPolicy(identity: () => McpCallerIdentity): McpToolPolicy {
  return {
    permit: (toolName, args) => permitMcpTool(identity(), toolName, args),
  };
}

const MUTATING_TOOL_READ_FIELDS: Partial<Record<McpToolName, readonly string[]>> = {
    codex_cloud_environment: ["environmentId", "expectedRevision"],
    seat_tick_settings: ["pipelineStageRuntime", "enabled", "wakeIntervalMinutes", "untilMinutes", "reason", "monitorPrompt", "replaceLine", "removeLine", "appendLine", "maintenance", "curation"],
    account_project_binding: ["action", "accountId", "allowedAccountIds", "bindings", "mode"],
    role_presets: ["overrides"], auto_updates: ["enabled"],
    dismiss_attention: ["target", "undo", "reason"],
};

/** Maintenance changes task metadata and inert proposals. New mutations fail closed. */
export function permitMaintainerTool(tool: McpToolName, args: McpToolArgs): McpToolVerdict {
  if (tool === "leave_lesson" && args.correction === true) return ALLOWED;
  if (voiceToolsProposalOrRead(tool, args)) return ALLOWED;
  if (tool === "claude_cloud_task" && args.action === "read") return ALLOWED;
  if (tool === "backfill_worktree_projects" && args.dryRun !== false) return ALLOWED;
  if (["create_task", "update_task", "agent_activity", "lifecycle_events"].includes(tool)) return ALLOWED;
  if (tool === "account_project_binding" && (args.action === undefined || args.action === "list")) return ALLOWED;
  const fields = MUTATING_TOOL_READ_FIELDS[tool];
  if (fields && !fields.some(field => args[field] !== undefined)) return ALLOWED;
  return { allowed: false, code: "maintainer_tool_refused", error: `A board maintenance run writes the board only through create_task and update_task; ${tool} would start, stop, send or change something else, so Delegatus refused it. Put what you wanted done on your attention list.` };
}

/** #2518: reporter evidence reads may keep internal poll/cursor receipts;
    operator-facing writes are a report preview and inert voice-tool proposals. This
    boundary runs before receipt replay, recovery or downstream dispatch. */
export function permitIssueReporterTool(tool: McpToolName, args: McpToolArgs): McpToolVerdict {
  if (tool === "leave_lesson" && args.correction === true) return ALLOWED;
  if (voiceToolsProposalOrRead(tool, args)) return ALLOWED;
  if (tool === "claude_cloud_task" && args.action === "read") return ALLOWED;
  if (tool === "issue_report" && (args.action === "hints" || args.action === "preview" || args.action === "show")) return ALLOWED;
  if (tool === "pipeline_action" && args.action === "preview") return ALLOWED;
  if (tool === "agent_activity" || tool === "lifecycle_events") return ALLOWED;
  if (tool === "account_project_binding" && (args.action === undefined || args.action === "list")) return ALLOWED;
  const fields = MUTATING_TOOL_READ_FIELDS[tool];
  if (fields && !fields.some(field => args[field] !== undefined)) return ALLOWED;
  return { allowed: false, code: "issue_reporter_write_refused", error: `An issue reporter starts no agents and no pipelines, and writes only issue_report preview; ${tool} would change something else, so Delegatus refused it. Return the evidence in your preview.` };
}

/** Reads are project-scoped for seats and maintenance runs. Workers see none. */
export function permitNeedsYouRead(
  authority: AttentionCallerAuthority,
  seats: readonly { conversationId: string; project: string | null }[],
  maintainer: { conversationId: string; project: string | null; endedScheduledRun?: boolean } | null,
  project: string | null,
): { allowed: true } | { allowed: false; error: string } {
  if (authority.kind === "root") return { allowed: true };
  if (authority.kind !== "unidentified" && maintainer?.conversationId === authority.conversationId && !maintainer.endedScheduledRun && maintainer.project && (project === null || maintainer.project === project)) return { allowed: true };
  if (authority.kind !== "unidentified" && seats.some(s => s.conversationId === authority.conversationId && s.project && (project === null || s.project === project))) return { allowed: true };
  return { allowed: false, error: "Needs-you reads require the operator, this project's designated seat or its maintenance run" };
}

/** The curator writes its checked pass and inert proposals; poll receipts are reads. */
export function permitCuratorTool(tool: McpToolName, args: McpToolArgs): McpToolVerdict {
  if (tool === "leave_lesson" && args.correction === true) return ALLOWED;
  if (voiceToolsProposalOrRead(tool, args)) return ALLOWED;
  if (tool === "claude_cloud_task" && args.action === "read") return ALLOWED;
  if (tool === "curate_rules" || tool === "agent_activity" || tool === "lifecycle_events") return ALLOWED;
  if (tool === "account_project_binding" && (args.action === undefined || args.action === "list")) return ALLOWED;
  if (tool === "backfill_worktree_projects" && args.dryRun !== false) return ALLOWED;
  const fields = MUTATING_TOOL_READ_FIELDS[tool];
  if (fields && !fields.some(field => args[field] !== undefined)) return ALLOWED;
  return { allowed: false, code: "curator_write_refused", error: `A curator changes memory only through curate_rules; ${tool} would change something else.` };
}

/* The fields that only select what these settings tools answer with. */
const SETTINGS_READ_KEYS: ReadonlySet<string> = new Set(["clientRequestId", "project", "repository", "verbose", "full", "compact", "detail", "includeHints"]);
const SETTINGS_TOOLS: ReadonlySet<McpToolName> = new Set<McpToolName>(["seat_tick_settings", "role_presets", "auto_updates"]);
/* The tools whose `recoveryOnly` call only looks up an earlier dispatch. */
const RECOVERY_LOOKUP_TOOLS: ReadonlySet<McpToolName> = new Set<McpToolName>(["send_message", "send_message_to_orchestrator", "spawn_agent"]);

/** What a seat whose revocation is recorded keeps (#5490): the calls that change
    no board, which are reads, lookups of what it already sent, its lessons and a
    stage report. They need no seat record, so an unreadable one stops none of
    them. The handoff to its successor is decided by the caller, which knows who
    that is. Every other mutating call, a new one included, is a write. */
export function revokedSeatMayCall(tool: McpToolName, args: McpToolArgs): boolean {
  if (tool === "leave_lesson" || tool === "stage_report" || tool === "agent_activity" || tool === "lifecycle_events") return true;
  // The pipeline bindings refuse a revoked seat themselves, and stay closed when its record cannot be read.
  if (tool === "create_pipeline" || tool === "pipeline_action" || tool === "pipeline_checks") return true;
  // A proposal persists changes even while it awaits operator approval.
  if (tool === "voice_tools" && (args.action === "list" || args.action === "status")) return true;
  if (args.recoveryOnly === true && RECOVERY_LOOKUP_TOOLS.has(tool)) return true;
  if ((tool === "claude_cloud_task" || tool === "codex_cloud_environment" || tool === "recorded_check" || tool === "curate_rules") && args.action === "read") return true;
  if (tool === "account_project_binding" && (args.action === undefined || args.action === "list")) return true;
  if (tool === "relay_clones" && (args.action === "list" || args.action === "status")) return true;
  if (tool === "issue_report" && (args.action === "hints" || args.action === "show")) return true;
  if (tool === "backfill_worktree_projects" && args.dryRun !== false) return true;
  return SETTINGS_TOOLS.has(tool) && Object.keys(args).every(key => SETTINGS_READ_KEYS.has(key)
    // Selects the local problem report a wake named; the note is written by other fields.
    || tool === "seat_tick_settings" && key === "problemId");
}

/** The roles whose writes Delegatus bounds, in the order the boundary asks
    them. `report` is where such a role puts what it would otherwise send. */
export const ROLE_WRITE_BOUNDARIES: ReadonlyMap<string, {
  permit: (tool: McpToolName, args: McpToolArgs) => McpToolVerdict;
  report: string;
}> = new Map([
  ["curator", { permit: permitCuratorTool, report: "Put it in your final message." }],
  ["issue-reporter", { permit: permitIssueReporterTool, report: "Put the evidence in your issue_report preview (action preview) and everything else in your final message." }],
  ["maintainer", { permit: permitMaintainerTool, report: "Put what you wanted done on the attention list in your final message." }],
]);

/** The operator permits every agent to propose; execution still needs their click. */
function voiceToolsProposalOrRead(tool: McpToolName, args: McpToolArgs): boolean {
  return tool === "voice_tools" && ["list", "status", "propose"].includes(String(args.action));
}
