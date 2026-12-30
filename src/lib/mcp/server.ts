import { relayImages, relayImageGuard, relayImageNote, withRelayImages, MAX_RELAY_IMAGE_CONTENT_BYTES, RELAY_IMAGE_LIMIT_NOTE } from "@/lib/externalRelay/ownerToolContent";
import { declaredClassSchema, repeatReasonSchema } from "@/lib/pipelines/accounting";
import { LEGATUS_ROUTE, LINKED_SEAT_RECEIPT_SCOPE } from "@/lib/links/seatMessageContract";
import { taskDeclarationSchema, acceptTaskSchema } from "@/lib/tasks/accounting";
import { AsyncLocalStorage } from "node:async_hooks";
import { FLOW_RETIREMENT } from "@/lib/flows/retirement";
import { restoreReportHints, type StoredReportHint } from "@/lib/issueReports/scrub";
import { ISSUE_REPORT_RESPONSE_RULE } from "@/lib/issueReports/approvalForm";
import { cloneFileCallBudgetMs } from "@/lib/externalRelay/cloneToolBudget";
import { telegramReactionMessageIdSchema, telegramReactionSchema } from "@/lib/telegram/bot/reactions";
import { documentSecret } from "@/lib/telegram/bot/documents";
import { captureProcessIdentity, processIdentityProvenDead, type ProcessIdentity } from "@/lib/processIdentity";
import { trackMcpClaim, installMcpLifecycle, logMcpLifecycle, drainMcpClaims } from "../../../bin/mcp-lifecycle.mjs";
import { declaredIndexes } from "@/lib/state/declaredIndexes";
import { assertStateStartupMutation, mayRunStateStartupMutation, MCP_PROBE_READ_ONLY_ENV } from "@/lib/stateOwnership";
import { blockingWaitRole } from "@/lib/blockingWaits";
import { shortIdsInAnswer, shortenHashesInText } from "@/lib/shortIds";
import { normalizeShortIdArgs } from "./shortIdArgs";
import { withMcpPageCursors, bindMcpPageCursorResult, mcpPageCursorCaller, MCP_PAGE_CURSOR_TOOLS, mcpPageCursorDescription, MCP_PAGE_CURSOR_RAW_RELAY_RESULTS } from "./pageCursors";
import { SHOW_VISUAL, VISUAL_CALL_MAX, VISUAL_KINDS } from "@/lib/visual/tool";
import { ownerHistoryFiltersSchema, relayAnswerDescription, relayAnswerSchema } from "@/lib/externalRelay/protocol";
import { relayServiceToolsSchema } from "@/lib/externalRelay/ownerServiceTools";
import { observeSqlite, parseSqliteJson } from "@/lib/sqliteReadAttribution";
import { runWithNativeCallProof } from "@/lib/attention/nativeCallProof";
import { nativeAdmissionMessage, type NativeCallerRefusal } from "@/lib/attention/nativeCaller";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { Database as BunDatabase } from "bun:sqlite";

import memoryProfileFormat from "../../../bin/memory-profile-format.json";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { z } from "zod";
import { renderedFrames } from "@/lib/pipelines/verdict";
import { textLengthError } from "@/lib/textLimits";
import { codePointText, normalizedUtf16Text, storedUtf16Text, utf16Text } from "@/lib/textLimitSchema";
import { recordedCheckInput } from "@/lib/recordedChecks/input";
import { pipelineResumeConditionSchema } from "@/lib/pipelines/pauseMetadata";
import { CLOUD_LIMIT_MAX_MINUTES, CLOUD_LIMIT_MIN_MINUTES, CLOUD_TURN_LIMIT_MS } from "@/lib/pipelines/cloudStage";
import { prototypePublishSchema } from "@/lib/prototypeReview/input";
import { safeTelegramPost } from "@/lib/prototypeReview/telegramPostFailure";
import type { LegatusHistoryProjection } from "@/lib/prototypeReview/legatusHistory";
import { MCP_MAX_TOOL_INPUT_ELEMENTS } from "./inputLimits";
import { receiptKey, requestDigest } from "./receiptIdentity";
export { receiptKey, requestDigest } from "./receiptIdentity";

import { FOCUS_TARGET_SHAPES } from "@/lib/attention/targets";
import { statePath } from "@/lib/configDir";
import { canRenewProjectStart, projectStartCheckpoint, startProjectInput, type ProjectStartCheckpoint } from "@/lib/projects/startContract";
import { openCurrentDatabase } from "@/lib/state/currentDatabase";
import { stateDatabaseBusy, stateLockAttempt, waitForStateLock } from "@/lib/state/lockWait";
import { deferredBeforeAnyWriter, witnessStoreWriters } from "./admittedWriters";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { DeadlineExceededError, deadlineSignal } from "@/lib/deadline";
import { DEFAULT_STALL_AFTER_MS } from "@/lib/lifecycle/limits";
import { operatorLocale } from "@/lib/operator/settings";
import { MEMORY_KINDS } from "@/lib/memory/kinds";
import { ORDER_SCOPES, ORDER_SUBJECTS, ORDER_TERMS } from "@/lib/decisions/orderTypes";
import {
  DEFAULT_FAIL_EDGE_ROUNDS,
  MAX_FAIL_EDGE_ROUNDS,
  MAX_PIPELINE_STAGES,
  MAX_STAGE_FINDING_CHARS,
  MAX_STAGE_OUTPUTS,
  MAX_STAGE_OUTPUT_PATH_LENGTH,
  MAX_STAGE_PROMPT_LENGTH,
  MAX_STAGE_REPORT_FINDINGS,
  MAX_STAGE_REPORT_SUMMARY_CHARS,
  MAX_STAGE_RESULT_CHARS,
  MIN_STARTED_PIPELINE_STAGES,
  PIPELINE_LIST_DEFAULT_LIMIT,
  PIPELINE_LIST_MAX_LIMIT,
} from "@/lib/pipelines/limits";
import { PIPELINE_ACTIONS, PIPELINE_DISALLOWED_ROLE_IDS, PIPELINE_FAIL_EDGE_EXHAUSTIONS, STAGE_FINDING_SEVERITIES } from "@/lib/pipelines/types";
import { procBackend } from "@/lib/proc";
import { parseMessageOrigin, type MessageOrigin } from "@/lib/runtime/messageOrigin";
import { lessonTextLength, ROLE_MEMORY_BOUNDS, RULE_LAYERS, RULE_MAX_CHARS, RULE_MIN_CHARS, WHY_MAX_CHARS, PROBLEM_MAX_CHARS, PROBLEM_EVIDENCE_MAX_CHARS, OPERATOR_QUOTE_MAX_CHARS, OPERATOR_QUOTE_MIN_CHARS } from "@/lib/memory/roleTypes";
import { ROLE_IDS, type RoleId } from "@/lib/roles/types";
import { SELECTED_TAIL_MAX_LINES } from "@/lib/selection/limits";
import { renderTaskColorRule } from "@/lib/tasks/colorRule";
import { renderTaskPriorityRule } from "@/lib/tasks/priority";
import { collapseSpaces } from "@/lib/tasks/summary";
import { TASK_STEPS_LIMIT } from "@/lib/tasks/steps";
import { TASK_NOTE_LIMIT, TASK_DETAILS_LIMIT, TASK_SUMMARY_HEADLINE_LIMIT, TASK_SUMMARY_TEXT_LIMIT, TASK_SUMMARY_LEFT_LIMIT, TASK_COLORS, TASK_HOLD_KINDS, TASK_PRIORITIES } from "@/lib/tasks/types";
import { TASK_DUE_STEP_ACTIONS } from "@/lib/tasks/dueStep";
import { isRetryableReportSend } from "@/lib/bridge/reportRetry";
import { BOT_MESSAGES_LIMIT, BOT_MESSAGES_MAX_CHARS, TELEGRAM_BOT_LIMITS } from "@/lib/telegram/bot/contracts";
import {
  MAX_SCOPE_PATHS, MAX_SNAPSHOT_CHARS_PER_CONVERSATION, MAX_SNAPSHOT_LAST_MESSAGES, MAX_SNAPSHOT_STRING_LENGTH,
  MIN_SNAPSHOT_STRING_LENGTH, VIEW_RESOLUTIONS, VIEW_SCOPE_KINDS,
} from "@/lib/view/types";

import { runWithMcpCallerResolution, runAsMcpHttpCaller, type McpHttpCaller } from "./callerContext";
import type { McpToolPolicy } from "./toolAllowlist";
import { MCP_TOOL_CATALOG_CAPABILITY } from "./toolCatalog";
import { proposalSchema as voiceToolProposalSchema } from "@/lib/voiceTools/contracts";

export const MCP_SERVER_NAME = "viewer";

/** Durable MCP replies can predate receipt scrubbing. Re-project Telegram
    failure details on fresh answers and receipt replays alike. */
function safePrototypeTelegramReceipts(value: unknown, seen = new WeakMap<object, unknown>(), depth = 0): unknown {
  if (!value || typeof value !== "object" || depth > 32) return value;
  const prior = seen.get(value);
  if (prior) return prior;
  if (Array.isArray(value)) {
    const output: unknown[] = [];
    seen.set(value, output);
    for (const item of value) output.push(safePrototypeTelegramReceipts(item, seen, depth + 1));
    return output;
  }
  const source = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  seen.set(value, output);
  for (const [key, item] of Object.entries(source)) {
    output[key] = key === "telegramPost" && item && typeof item === "object"
      ? safeTelegramPost(item as import("@/lib/prototypeReview/types").PrototypeTelegramPost)
      : safePrototypeTelegramReceipts(item, seen, depth + 1);
  }
  return output;
}

/** Flow tools left the tool list with the flow engine. A session that still
    holds the old list gets one clear answer naming the tools that replace
    them; nothing is read, written or recorded for the call. */
export const RETIRED_FLOW_TOOL_NAMES = ["list_flows", "get_flow", "flow_action"] as const;
/** Names an installed updater from before the candidate-catalog probe still
    expects in tools/list. Only the health-probe server registers them. */
export const MCP_UPDATE_BRIDGE_TOOL_NAMES = ["suggest_replies", ...RETIRED_FLOW_TOOL_NAMES] as const;
const RETIRED_FLOW_TOOL_REPLACEMENT = ["create_pipeline", "list_pipelines", "get_pipeline", "pipeline_action"] as const;
const RETIRED_FLOW_TOOL_ANSWER = `${FLOW_RETIREMENT.error} Call ${RETIRED_FLOW_TOOL_REPLACEMENT.join(", ")}: a review runs as a reviewer run stage with a fail edge to a fix stage.`;

export const MCP_TOOL_NAMES = [
  "start_project",
  "grant_agent_browser_access",
  "voice_tools",
  "spawn_agent",
  "list_unknown_launch_claims",
  "send_message",
  "message_receipt",
  "create_task",
  "update_task",
  "create_pipeline",
  "pipeline_checks",
  "pipeline_action",
  "stage_report",
  "recorded_check",
  "leave_lesson",
  "curate_rules",
  "link_task_to_pipeline",
  "list_conversations",
  "search_transcripts",
  "search_memory",
  "backfill_worktree_projects",
  "get_conversation",
  "conversation_deliverability",
  "conversation_messages",
  "deploy_exact_sha",
  "close_deployment_work",
  "get_pipeline",
  "board_snapshot",
  "list_pipelines",
  "conversation_action",
  "operator_snapshot",
  "list_tasks",
  "get_task",
  "deployment_status",
  "resources",
  "conversation_migration",
  "agent_fleet",
  "agent_activity",
  "lifecycle_events",
  "request_attention",
  "publish_prototype_review",
  "resend_prototype_review_telegram",
  "read_prototype_review",
  "legatus_decide",
  "request_secret",
  "read_secret_request",
  "dismiss_attention",
  "set_form_deadline",
  "record_operator_decision",
  "bridge_report",
  "bridge_directive",
  "get_orchestrator",
  "create_orchestrator",
  "send_message_to_orchestrator",
  "ask_orchestrator_in_parallel",
  "rotate_orchestrator",
  "seat_tick_settings",
  "account_project_binding",
  "codex_cloud_environment",
  "claude_cloud_task",
  "role_presets",
  "auto_updates",
  "account_limits",
  "telegram_bot_chats",
  "telegram_bot_send",
  "telegram_bot_send_media",
  "telegram_bot_send_document",
  "telegram_bot_reactions",
  "telegram_bot_set_reaction",
  "telegram_bot_messages",
  "relay_owner_history",
  "relay_trusted_requesters",
  "relay_clones",
  "relay_answer",
  "relay_service_tools",
  "issue_report",
  "github_app_connect",
  "link_check_address",
  "link_propose",
  "link_share_project",
  "show_visual",
] as const;

export type McpToolName = typeof MCP_TOOL_NAMES[number];
type ReceiptRetention = "bounded" | "durable";

export const MUTATING_MCP_TOOL_NAMES = new Set<McpToolName>([
  "relay_clones",
  "start_project",
  "grant_agent_browser_access",
  "recorded_check",
  "voice_tools",
  "backfill_worktree_projects",
  "spawn_agent",
  "send_message",
  "create_task",
  "update_task",
  "create_pipeline",
  "pipeline_checks",
  "pipeline_action",
  /* Records the calling attempt's own completion, which the stage then settles
     on. A replayed clientRequestId must answer with the report the first call
     recorded rather than replace it a second time, and that record outlives
     this process. */
  "stage_report",
  /* Appends the calling attempt's lessons to role memory. A replayed
     clientRequestId must answer with the rules the first call left rather than
     leave them a second time. */
  "leave_lesson",
  "curate_rules",
  "link_task_to_pipeline",
  "deploy_exact_sha",
  "close_deployment_work",
  "conversation_action",
  "conversation_migration",
  /* Digest polls advance a durable relay cursor, so their receipts must
     survive the MCP process: a replayed clientRequestId has to return the same
     relay rather than skip past events the caller never saw. */
  "lifecycle_events",
  /* Reads liveness, but appends the stalls and exits it finds to the same
     durable journal — for exactly the reason `lifecycle_events` is here, so it
     is classified the same way rather than looking read-only by name. */
  "agent_activity",
  "request_attention",
  "publish_prototype_review",
  "resend_prototype_review_telegram",
  "legatus_decide",
  /* Creates or withdraws a secret request the operator answers in Delegatus.
     A replayed clientRequestId answers the request the first call made. */
  "request_secret",
  /* Clears a needs-you flag the operator is shown, durably and attributed. A
     replayed clientRequestId must answer with the first result rather than
     clear again something that asked anew since. */
  "dismiss_attention",
  /* Moves a form's answer deadline; a replay must answer the first write. */
  "set_form_deadline",
  "record_operator_decision",
  /* Appends to the durable bridge log, so a replayed clientRequestId must return
     the original receipt rather than append the report a second time. */
  "bridge_report",
  /* Delivers an instruction to the manager. Its own derived id is what makes a
     retry idempotent, and the receipt must outlive the MCP process for that. */
  "bridge_directive",
  /* Designation, delivery and rotation are durable side effects: a replayed
     clientRequestId must return the original receipt, never designate, spawn
     or deliver a second time. get_orchestrator is a read and stays bounded. */
  "create_orchestrator",
  "send_message_to_orchestrator",
  /* Starts the seat's parallel self (docs/design/ghost-seat.md §5): a fork, a
     host and a delivery. A replayed clientRequestId resumes the same record. */
  "ask_orchestrator_in_parallel",
  "rotate_orchestrator",
  /* Writes a project's durable tick settings when it carries a change (#1275).
     A pure read of the same tool changes nothing, but the receipt has to
     outlive this process either way: a replayed clientRequestId must answer
     with what the first call recorded. */
  "seat_tick_settings",
  /* Writes the durable account↔project bindings when it carries a change
     (#1279), and the record it answers with outlives this process either way:
     a replayed clientRequestId must answer with what the first call recorded. */
  "account_project_binding",
  "codex_cloud_environment",
  "claude_cloud_task",
  /* Writes the durable role mapping and appends its audit line when it carries
     `overrides` (#2019); a read of the same tool changes nothing, but the
     receipt has to outlive this process either way: a replayed clientRequestId
     must answer with what the first call recorded rather than write again. */
  "role_presets",
  /* Switches automatic updates when it carries `enabled`, recorded with its
     writer in the Update dialog's history; a read changes nothing, but a
     replayed clientRequestId must answer with what the first call recorded
     rather than switch and record a second time. */
  "auto_updates",
  /* Posts or reacts in a Telegram chat. Replay the first receipt under the same key. */
  "telegram_bot_send",
  "telegram_bot_send_media",
  "telegram_bot_send_document",
  "telegram_bot_set_reaction",
  /* Records a preview and files one issue (#2518). A replayed clientRequestId
     must answer with the issue the first call filed, never file a second. */
  "issue_report",
  "github_app_connect",
  /* Files a link request with another install and a decision form, or shares a
     project; both are held under the caller's key (docs/design/linked-installs.md M.14). */
  "link_propose",
  "link_share_project",
]);

/** Private request data is never receipted. Service actions use the relay call id for idempotency. */
export const RECEIPT_FREE_READ_TOOLS = new Set<McpToolName>(["list_unknown_launch_claims", "relay_owner_history", "relay_answer", "relay_service_tools", "relay_trusted_requesters", SHOW_VISUAL]);

/** Explicit allowlist: read-like tools with durable effects still need keys. */
export const OPTIONAL_READ_KEY_TOOLS = new Set<McpToolName>([
  "relay_owner_history",
  "relay_trusted_requesters",
  "relay_answer",
  "relay_service_tools",
  "read_prototype_review",
  "read_secret_request",
  "list_unknown_launch_claims", "message_receipt", "list_conversations", "search_transcripts", "get_conversation",
  "conversation_deliverability", "conversation_messages", "get_pipeline", "board_snapshot",
  "list_pipelines", "list_tasks", "get_task",
  "deployment_status", "resources", "get_orchestrator", "account_limits", "agent_fleet",
  "link_check_address",
  SHOW_VISUAL,
]);

export const isMutatingMcpTool = (tool: McpToolName): boolean => MUTATING_MCP_TOOL_NAMES.has(tool);


/**
 * Calls whose binding is idempotent over its own durable state, so a claim the
 * previous process never settled is RECONCILED by re-running the binding
 * rather than answered `call_interrupted` forever (#873 review, finding 3).
 *
 * `request_attention` qualifies because the operation's identity is written on
 * the attention record itself: the re-run adopts that record — one record, one
 * notice — and finally settles the durable receipt, so the retry that used to be a
 * permanent dead end becomes the deterministic answer to what actually
 * happened. The digest check above still refuses a same-id call with
 * different arguments.
 *
 * Archive and unarchive qualify at the action level: board hidden placement is
 * content-idempotent, so a retry after the board write converges without
 * another revision. Other conversation actions still require live runtime
 * ownership and remain outside interrupted recovery.
 *
 * Resolving a pipeline decision persists its request key, actor, answer and
 * stage fences alongside the new attempt. Re-running that action either admits
 * the answer once or returns the saved answer, including after a process exit
 * between pipeline persistence and receipt completion.
 */
const INTERRUPTED_RECOVERABLE_TOOLS: ReadonlySet<McpToolName> = new Set<McpToolName>([
  "start_project",
  "recorded_check",
  // Deployment admission persists the key before starting work. A lost control
  // reply can therefore be reconciled through that same admission key.
  "deploy_exact_sha",
  "close_deployment_work",
  "request_attention",
  // The Viewer owns the Telegram send claim. Re-dispatching this tool after
  // the MCP receipt store reopens lets that durable claim answer uncertain or
  // replay the completed Telegram receipt without repeating the HTTP send.
  "telegram_bot_send_media",
  "telegram_bot_send_document",
  /* The Viewer keys a publication by its caller and clientRequestId and checks
     the payload's digest under its publication lock, so a re-dispatch either
     publishes the round the stopped process never wrote or answers with the
     one it did, whose copies no longer need the source files. A changed
     payload under the same key is refused by the digest check above. */
  "publish_prototype_review",
  "resend_prototype_review_telegram",
  /* The Viewer derives the request id from the caller and clientRequestId and
     checks the argument digest, so a re-dispatch answers the one request the
     stopped call created, or creates it once. A withdrawal converges the same
     way: a repeat answers the request it already withdrew. */
  "request_secret",
  // The downstream service persists caller/key receipts and one request row
  // per repository before publishing its idempotent form.
  "github_app_connect",
  // A repeated proposal answers with the one still waiting and its form;
  // sharing a shared project changes nothing.
  "link_propose",
  "link_share_project",
]);

/**
 * Tools whose Viewer route keeps its own claim under the caller's
 * clientRequestId and answers a repeat from that claim. A cached answer that
 * says the outcome is unknown is asked again there: the route replays the
 * finished operation, reports its own uncertainty, or runs the request it
 * never received once (#3786). The cached unknown used to answer every
 * repeat, so the caller never learned what the route already knew.
 *
 * Seat rotation is not listed: its project is named by a display name that
 * can come to mean another project between the two calls. It recovers through
 * {@link rotationOutcomeOpen} instead, where the repeat carries the canonical
 * project its first answer recorded and the rotation route refuses a key that
 * already names another project's seat change.
 */
const VIEWER_CLAIMED_TOOLS: ReadonlySet<McpToolName> = new Set<McpToolName>([
  "telegram_bot_send",
  "telegram_bot_send_media",
  "telegram_bot_send_document",
]);

/**
 * A rotate_orchestrator answer that settled no rotation yet: an accepted launch
 * whose successor has not seated, or an interrupted or unknown outcome. Its
 * same-key repeat asks the Viewer again instead of answering from the cache.
 * The rotation route replays the durable seat intent under the same key, and
 * refuses a key that already names another project, so the repeat reaches the
 * seat the first call addressed or nothing. A refusal and a finished rotation
 * stay cached; a stuck-intent close is idempotent in the route itself.
 */
function rotationOutcomeOpen(args: McpToolArgs, result: McpToolResult): boolean {
  if (args.closeStuckIntent !== undefined) return false;
  if (result.ok) return result.pending === true || result.code === "rotation_launch_pending";
  return result.code === "call_interrupted"
    || result.code === "outcome_unknown" && isRecord(result.details) && result.details.outcome === "unknown";
}

function interruptedCallIsRecoverable(toolName: McpToolName, args: McpToolArgs): boolean {
  if (INTERRUPTED_RECOVERABLE_TOOLS.has(toolName)) return true;
  if (toolName === "pipeline_action") return ["resolve-decision", "continue-review", "accept-head", "convert-legacy-review", "revert-legacy-review"].includes(String(args.action));
  if (toolName !== "conversation_action") return false;
  return args.action === "archive" || args.action === "unarchive";
}

export type McpToolArgs = Record<string, unknown> & { clientRequestId?: unknown };
export type McpToolPayload = Record<string, unknown>;
const BOARD_READ_TOOLS = new Set(["list_tasks", "list_pipelines"]);
export interface McpResponseAuthority { checks: Array<() => void> }

function boardReadFailure(tool: string, args: McpToolArgs, error: unknown): McpToolResult {
  const details = error instanceof McpToolRefusal ? error.details : undefined;
  return failure(tool, clientRequestId(args), typeof details?.code === "string" ? details.code : "tool_failed",
    error instanceof Error ? error.message : String(error), details ? details.retryable === true : true, false, details);
}

function responseAuthorityResult(tool: string, args: McpToolArgs, authority: McpResponseAuthority | undefined, result: McpToolResult): McpToolResult {
  if (isOriginalKeyLookupResult(result)) return result;
  try { for (const check of authority?.checks ?? []) check(); return result; }
  catch (error) {
    if (BOARD_READ_TOOLS.has(tool)) return boardReadFailure(tool, args, error);
    const code = error instanceof McpToolRefusal && typeof error.details.code === "string" ? error.details.code : "caller_unidentified";
    return failure(tool, clientRequestId(args), code, error instanceof McpToolRefusal ? error.message : "caller authority changed before response", false, false,
      error instanceof McpToolRefusal ? error.details : { code });
  }
}

export function retainResponseAuthority(context: McpToolCallContext, check: () => void): void {
  if (!context.responseAuthority) return;
  const withinCall = AsyncLocalStorage.snapshot();
  context.responseAuthority.checks.push(() => withinCall(check));
}

export interface McpBoardRead {
  project: string;
  scope: string;
  assert(): void;
}

export interface McpToolCallContext {
  /** In-process access to the serving Viewer's original-key receipt. */
  projectStartReceipts?: ProjectStartReceiptStore;
  responseAuthority?: McpResponseAuthority;
  /** Canonical target selected for this invocation before receipt admission. */
  receiptProject?: string;
  /** Board selection and current authority captured before normalization can await. */
  boardRead?: McpBoardRead;
  /** Canonical selection resolved by the workspace fence; never a wire argument. */
  resolvedBoardProject?: string;
  /** Authenticated in-process operator selection; never read from tool arguments. */
  operatorBoardProject?: string;
  /** Call-local curator disclosure fence, retained through SDK serialization. */
  curatorResponse?: { assertCurrent?: () => void };
  /** Trusted read projection; never accepted from serialized tool arguments. */
  redactText?: (text: string) => string;
  /** Resolve the actual history source before reading or clipping its text. */
  workspaceTranscript?: (path: string) => { project: string; projectText?: LegatusHistoryProjection };
  signal?: AbortSignal;
  deadlineAt?: number;
  /** An earlier attempt of this logical deploy may have reached admission. */
  priorAttemptUncertain?: boolean;
  /** Server-issued generation for the task transaction's append receipt. */
  taskAppendGeneration?: string;
  /** Durable MCP receipt proving a prior attempt was accepted. */
  priorAcceptedDeployment?: { deploymentId: string; revision: string };
  /** Numeric transport subphases, supplied by the service, never tool arguments. */
  recordTiming?: (phase: "http", milliseconds: number) => void;
  /** Encoded HTTP-validated prototype identity; the effect endpoint rechecks it. */
  prototypeReceiptScope?: string;
  /** Call-local media projection from an already authorized exact form read. */
  refreshPrototypeFormReceipt?: (result: McpToolSuccess) => McpToolSuccess;
  /** #1490: the durable binding this call's dispatch must use. Present only on
      a recoverable mutation's single dispatch; the binding reads its downstream
      idempotency key from here rather than deriving one of its own. */
  binding?: McpRequestBinding;
  /** Revalidate this invocation's native generation at the transport boundary. */
  assertCaller?: () => void;
  /** Trusted authorization of full result identities, before display compaction. */
  assertResult?: (result: McpToolResult) => void;
  /** Persist a newly created orchestrator recipient before its first send. */
  bindCreatedTarget?: (identity: string) => Promise<void>;
  /** #1490: written by the transport the moment the request may be on the
      wire. A failure raised while this still says `false` happened before any
      dispatch, which is the only way an error without an id proves that the
      server did nothing. */
  dispatch?: McpDispatchTracker;
  /** #1629: the native work identity this request arrived with, read off the
      protocol envelope rather than the arguments. See {@link McpNativeWork}. */
  nativeWork?: McpNativeWork | null;
}

/**
 * What native Codex says about the work that made this call (#1629).
 *
 * Installed 0.154.0 puts its backing turn identity on the JSON-RPC request
 * itself — `params._meta["x-codex-turn-metadata"]` — and repeats the thread on
 * `params._meta.threadId`. The evidence and its limits are recorded in
 * `docs/design/native-voice-work-identity.md`: eighteen real calls across three
 * isolated fixture runs, with a forged-argument case proving that the same names
 * placed in `arguments` never reach this object.
 *
 * THIS IS TRANSPORT PROVENANCE. It cannot widen what a caller
 * may do; it only lets a reader tell one of that caller's turns from another,
 * which is what the voice ledger needs and what conversation identity alone
 * could never supply. A caller that presents none is not refused — it simply
 * cannot have an implicit voice card resolved for it.
 */
export interface McpNativeWork {
  threadId: string;
  turnId: string;
  /** `turn_trigger`: `"realtime"` for a turn native started from a call. */
  turnTrigger: string | null;
  /** The tool-call occurrence within that turn. */
  callId: string | null;
  /** The provider output item this call came from. */
  itemId: string | null;
}

function metaString(source: Record<string, unknown> | null, key: string): string | null {
  const value = source?.[key];
  return typeof value === "string" && value.length > 0 && value.length <= 200 ? value : null;
}

function metaObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * Read the native work identity off one request's `_meta`, or answer null.
 *
 * Strict on purpose. A turn metadata object whose `thread_id` disagrees with the
 * envelope's own `threadId` describes something this reader has no model for, so
 * it yields nothing rather than picking one — an inconsistent claim is weaker
 * evidence than no claim, not stronger.
 */
export function nativeWorkFromRequestMeta(meta: unknown): McpNativeWork | null {
  const envelope = metaObject(meta);
  if (!envelope) return null;
  const turn = metaObject(envelope["x-codex-turn-metadata"]);
  const turnId = metaString(turn, "turn_id");
  const threadId = metaString(envelope, "threadId") ?? metaString(turn, "thread_id");
  if (!turnId || !threadId) return null;
  const turnThreadId = metaString(turn, "thread_id");
  if (turnThreadId && turnThreadId !== threadId) return null;
  return {
    threadId,
    turnId,
    turnTrigger: metaString(turn, "turn_trigger"),
    callId: metaString(envelope, "callId"),
    itemId: metaString(envelope, "itemId"),
  };
}

export interface McpDispatchTracker {
  attempted: boolean;
}
export interface McpReceiptAccess {
  project: string;
  fingerprint: string;
  assert(): void;
}
function curatorDisclosureResult(tool: string, args: McpToolArgs, authority: McpToolCallContext["curatorResponse"], result: McpToolResult): McpToolResult {
  try { authority?.assertCurrent?.(); return result; }
  catch (error) {
    return failure(tool, clientRequestId(args), "CURATE_CALLER", error instanceof Error ? error.message : "curator authority changed", false, false, { code: "CURATE_CALLER" });
  }
}
export type McpToolBinding = ((args: McpToolArgs, context?: McpToolCallContext) => Promise<McpToolPayload>) & {
  /** Server-derived caller and project, captured before consulting a receipt. */
  receiptIdentity?: () => string;
  /** A saved answer can outlive the caller's authority over its lane. */
  currentPublicationChallenge?: (pipelineId: string, sha?: string) => string | undefined;
  /** Pin a project selected by this tool, including an implicit selection. */
  captureReceiptTarget?: (args: McpToolArgs) => McpReceiptAccess;
  captureBoardRead?: (args: McpToolArgs, context: McpToolCallContext) => McpBoardRead;
  /** Curator apply only: pin current disclosure authority and read its atomic
   * domain acknowledgement. This hook must never dispatch an apply. */
  curatorApplyRecovery?: (args: McpToolArgs) => Promise<{ assertCurrent: () => void; recoverCommitted: () => McpToolPayload | null }>;
  /** Caller-dependent checks before receipt reads, claims or in-process joins.
      An optional returned assertion is retained through the final response.
      Neither check may mutate state. */
  authorizeReceipt?: (args: McpToolArgs, context?: McpToolCallContext) => void | (() => void) | Promise<void | (() => void)>;
  /** Fresh admission checks, after authority and existing-receipt lookup,
      before any claim. Mutable names must not conceal a recorded result. */
  prepareAdmission?: (args: McpToolArgs) => void | Promise<void>;
  /** Identity whose attribution the atomic task append uses. */
  taskAppendCaller?: () => string;
  /** Who the receipt belongs to, as the Viewer decides it for this call (the
      caller and the target it is allowed to reach). Asked before every receipt
      read, claim or in-process join, and part of the receipt's key, so one
      caller's clientRequestId never answers another's. A refusal burns nothing.
      Must not mutate state. */
  receiptScope?: (args: McpToolArgs, context?: McpToolCallContext) => Promise<string | null>;
  /** Optional identity-only scope for a settled receipt read before workspace
   * admission. Must prove current caller ownership without consulting workspace
   * grants or dispatching. Null requires the ordinary admission path. */
  replayReceiptScope?: (args: McpToolArgs) => string | null;
  /** Resolve guarded references to their retained full identity before hashing a receipt. */
  canonicalizeReceiptArgs?: (args: McpToolArgs) => McpToolArgs;
};
export type McpToolBindings = Record<McpToolName, McpToolBinding>;

export interface McpBoundedNumericArg {
  path: readonly string[];
  min: number;
  max: number;
  fallback: number;
  role?: RoleId;
}

/**
 * Agent-facing numeric bounds whose nearest-valid interpretation is harmless.
 *
 * Deliberately absent: operator_snapshot.caller.pid (process identity),
 * conversation_migration.expectedRevision (concurrency identity), and
 * bridge_directive.utterance/ref (durable delivery identity). Those values keep
 * exact validation at the protocol boundary.
 */
export const MCP_BOUNDED_NUMERIC_ARGS: Partial<Record<McpToolName, readonly McpBoundedNumericArg[]>> = {
  spawn_agent: [
    { path: ["roleParams", "parallelN"], min: 1, max: 8, fallback: 1, role: "reviewer" },
  ],
  list_conversations: [
    { path: ["limit"], min: 1, max: 100, fallback: 50 },
  ],
  relay_owner_history: [{ path: ["limit"], min: 1, max: 100, fallback: 50 }],
  telegram_bot_messages: [
    { path: ["limit"], ...BOT_MESSAGES_LIMIT },
    { path: ["maxChars"], ...BOT_MESSAGES_MAX_CHARS },
  ],
  search_transcripts: [
    { path: ["limit"], min: 1, max: 100, fallback: 6 },
  ],
  search_memory: [
    { path: ["limit"], min: 1, max: 20, fallback: 10 },
  ],
  get_conversation: [
    { path: ["maxRecords"], min: 1, max: 500, fallback: 100 },
    { path: ["maxChars"], min: 1, max: 16_000, fallback: 4_000 },
    { path: ["tailLines"], min: 1, max: SELECTED_TAIL_MAX_LINES, fallback: 1 },
  ],
  conversation_messages: [
    { path: ["limit"], min: 1, max: 200, fallback: 20 },
    { path: ["maxChars"], min: 1, max: 16_000, fallback: 4_000 },
  ],
  board_snapshot: [
    { path: ["limit"], min: 1, max: 200, fallback: 100 },
  ],
  list_pipelines: [
    { path: ["limit"], min: 1, max: PIPELINE_LIST_MAX_LIMIT, fallback: PIPELINE_LIST_DEFAULT_LIMIT },
  ],
  operator_snapshot: [
    { path: ["text", "lastMessages"], min: 1, max: MAX_SNAPSHOT_LAST_MESSAGES, fallback: 6 },
    { path: ["text", "maxCharsPerConversation"], min: 1, max: MAX_SNAPSHOT_CHARS_PER_CONVERSATION, fallback: 3_000 },
  ],
  list_tasks: [
    { path: ["limit"], min: 1, max: 200, fallback: 100 },
  ],
  deployment_status: [
    { path: ["limit"], min: 1, max: 100, fallback: 25 },
  ],
  agent_fleet: [{ path: ["limit"], min: 1, max: 200, fallback: 50 }],
  agent_activity: [
    { path: ["stallAfterMs"], min: 1_000, max: 6 * 60 * 60_000, fallback: DEFAULT_STALL_AFTER_MS },
    { path: ["limit"], min: 1, max: 200, fallback: 100 },
  ],
  lifecycle_events: [
    { path: ["afterSeq"], min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 },
    { path: ["limit"], min: 1, max: 200, fallback: 50 },
    { path: ["maxItems"], min: 1, max: 25, fallback: 10 },
  ],
};

function compareDecimalIntegerToBound(value: string, bound: number): number {
  const unsigned = value.replace(/^[+-]/, "").replace(/^0+/, "") || "0";
  const negative = value.startsWith("-") && unsigned !== "0";
  const boundNegative = bound < 0;
  if (negative !== boundNegative) return negative ? -1 : 1;
  const boundUnsigned = String(Math.abs(bound));
  const magnitude = unsigned.length === boundUnsigned.length
    ? unsigned === boundUnsigned ? 0 : unsigned < boundUnsigned ? -1 : 1
    : unsigned.length < boundUnsigned.length ? -1 : 1;
  return negative ? -magnitude : magnitude;
}

function boundedNumericValue(value: unknown, spec: McpBoundedNumericArg): number {
  if (typeof value === "number" && Number.isInteger(value)) {
    return Math.max(spec.min, Math.min(spec.max, value));
  }
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
    const integer = value.trim();
    if (compareDecimalIntegerToBound(integer, spec.min) < 0) return spec.min;
    if (compareDecimalIntegerToBound(integer, spec.max) > 0) return spec.max;
    return Number(integer);
  }
  if (typeof value === "string"
    && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) {
    const numeric = Number(value.trim());
    if (numeric === Number.POSITIVE_INFINITY) return spec.max;
    if (numeric === Number.NEGATIVE_INFINITY) return spec.min;
    if (Number.isInteger(numeric)) return Math.max(spec.min, Math.min(spec.max, numeric));
  }
  return Math.max(spec.min, Math.min(spec.max, spec.fallback));
}

function valueAtPath(args: McpToolArgs, pathParts: readonly string[]): unknown {
  let value: unknown = args;
  for (const part of pathParts) {
    if (!isRecord(value)) return undefined;
    value = value[part];
  }
  return value;
}

function setValueAtPath(args: McpToolArgs, pathParts: readonly string[], value: number): void {
  let target: Record<string, unknown> = args;
  for (const part of pathParts.slice(0, -1)) {
    const nested = isRecord(target[part]) ? { ...target[part] } : {};
    target[part] = nested;
    target = nested;
  }
  target[pathParts.at(-1)!] = value;
}

export function normalizeBoundedMcpNumerics(
  toolName: McpToolName,
  args: McpToolArgs,
): { args: McpToolArgs; clamped?: Record<string, number> } {
  const specs = MCP_BOUNDED_NUMERIC_ARGS[toolName];
  if (!specs?.length) return { args };
  const normalized = { ...args };
  const clamped: Record<string, number> = {};
  for (const spec of specs) {
    if (spec.role !== undefined && args.role !== spec.role) continue;
    const input = valueAtPath(args, spec.path);
    if (input === undefined) continue;
    const applied = boundedNumericValue(input, toolName === "search_transcripts" && args.order === "newest" ? { ...spec, fallback: 20 } : spec);
    setValueAtPath(normalized, spec.path, applied);
    if (typeof input !== "number" || !Object.is(input, applied)) {
      clamped[spec.path.join(".")] = applied;
    }
  }
  return Object.keys(clamped).length ? { args: normalized, clamped } : { args: normalized };
}

export type McpToolSuccess = McpToolPayload & {
  ok: true;
  toolName: McpToolName;
  clientRequestId: string | null;
  replayed: boolean;
};

export type McpToolFailure = {
  ok: false;
  toolName: string;
  clientRequestId: string | null;
  replayed: boolean;
  error: string;
  code: string;
  retryable: boolean;
  /** The continuation was unavailable; restart the page query without cursor. */
  cursorReset?: true;
  /** Structured evidence a binding attached to its refusal, so an agent gets the
      same payload an HTTP caller does instead of only the prose message. */
  details?: McpToolPayload;
};

/** Thrown by a binding that refuses with machine-readable evidence. */
export class McpToolRefusal extends Error {
  constructor(message: string, readonly details: McpToolPayload) {
    super(message);
    this.name = "McpToolRefusal";
  }
}

/** A task command refusal read from, or committed with, the append receipt. */
export class McpTaskAppendRefusal extends McpToolRefusal {}

/**
 * A refusal that happened BEFORE the operation was admitted (#1766).
 *
 * The binding has proven that nothing was created, reserved or dispatched — a
 * store lock that was never taken is the case this exists for. Such a refusal
 * does not consume the `clientRequestId`: its claim is released instead of
 * settled, so repeating the SAME logical call under the SAME key runs the
 * operation again rather than replaying the refusal for ever. A refusal that
 * IS meant to be remembered stays an ordinary `McpToolRefusal`, answers
 * `retryable: false`, and keeps its receipt.
 */
/**
 * Mutating tools whose every effect is a write to a store of this process,
 * so a state-lock deferral raised before any such store admitted a writer
 * proves the call changed nothing ({@link deferredBeforeAnyWriter}). A tool
 * that reaches another process or a network before its first write here does
 * not belong: the witness cannot see that effect. A tool is added once its
 * binding has been read for that order.
 */
const STORE_ONLY_MUTATING_TOOLS: ReadonlySet<string> = new Set(["seat_tick_settings", "record_operator_decision"]);

export class McpUnadmittedRefusal extends McpToolRefusal {
  constructor(message: string, details: McpToolPayload = {}) {
    super(message, {
      outcome: "not-executed",
      evidence: "not-admitted",
      nextAction: "retry-same-key",
      ...details,
    });
    this.name = "McpUnadmittedRefusal";
  }
}

/** Publication owns an idempotent Viewer operation that may outlive this wait.
    Keep its receipt open so the original key can recover the round. */
export class McpPrototypePublicationPendingError extends Error {}

/** The deploy request may already be admitted. Keep its original key open. */
export class McpDeploymentPendingError extends Error {}

export type McpToolResult = McpToolSuccess | McpToolFailure;

function isOriginalKeyLookupResult(result: McpToolResult): boolean {
  if (result.code !== "outcome_unknown") return false;
  const details = result.details;
  return typeof details === "object" && details !== null
    && "nextAction" in details && details.nextAction === "original-key-lookup";
}

/**
 * Where one recoverable mutation's dispatch stands (#1490).
 *
 * `claimed` — the receipt row exists and NOTHING has been sent: the process
 * that owns it has not yet marked the dispatch. `dispatching` — the owner wrote
 * this marker before its one and only POST, so the server may hold the request
 * from this moment on. `not-executed` means the claim was permanently
 * closed before dispatch or downstream admission was atomically fenced. `settled` — a result was
 * written. Rows written before this field existed carry null and are treated
 * as legacy: their fate is whatever downstream evidence says, never assumed.
 */
export type McpDispatchStage = "claimed" | "dispatching" | "not-executed" | "settled";

/** The server-resolved identity of who made a recoverable call. Never read
    from the arguments: the authority resolver decides it. */
export interface McpRequestCaller {
  kind: "root" | "worker" | "unidentified";
  conversationId: string | null;
  project: string | null;
  /** Server-derived predecessor seats that the current caller may recover. */
  predecessors?: string[];
  /** A verified designation at the time of this launch. */
  seatEpoch?: number;
  /** Refusal diagnostics only; unidentified callers never persist a binding. */
  admission?: NativeCallerRefusal;
  /** This call's approved generation; older receipts retain conversation ownership. */
  nativeProof?: string;
}

export interface McpRequestTarget {
  /** Canonical project of the target (the recipient's for a send, the
      launch directory's for a spawn), or null when it has none. */
  project: string | null;
  /** Canonical target identity: the alias-resolved conversation id or
      transcript path for a send, the resolved working directory for a spawn. */
  identity: string | null;
}

/** What a recoverable tool's binding contributes to the durable claim. */
export interface McpRequestBindingInput {
  caller: McpRequestCaller;
  target: McpRequestTarget;
  /** The EXACT idempotency key handed downstream (clientAttemptId for a
      spawn, clientMessageId for a send). Persisted so recovery reads the same
      key the dispatch used, never a recomputed one. */
  downstreamKey: string;
  spawnRegistry?: string;
  /** Relay admission's server-derived text and author, captured before dispatch
      so recovery verifies the actual durable payload after rotation/restart. */
  sendPayload?: { text: string; origin: MessageOrigin; requesterRequestId?: string };
  /** Sender outbox CAS fence carried only by a safe same-key retry. */
  seatMessageFence?: string;
}

/** The identity persisted with a recoverable mutation's claim, before its
    dispatch, so recovery under the original clientRequestId can be authorised
    and can find the downstream record without any caller-supplied fact. */
export interface McpRequestBinding extends McpRequestBindingInput {
  version: 1;
  toolName: McpToolName;
  clientRequestId: string;
  /** The process that holds the claim, so a `claimed` row whose owner is gone
      can be closed as never dispatched instead of waiting forever. */
  owner: ProcessIdentity;
  /** Local bindings use only process custody; this grants no caller authority. */
  localDispatch?: true;
  claimGeneration?: string;
  /** Caller digest on dispatches backed by an atomic task append receipt. */
  taskAppendCaller?: string;
  /** Original arguments beneath a seat retry's nonce-bound storage digest. */
  seatMessageDigest?: string;
  claimedAt: string;
  projectStart?: ProjectStartCheckpoint;
}

export interface McpReceiptRecord {
  digest: string;
  result: McpToolResult | null;
  /** Stronger terminal recovery, kept separately from the ordinary replay. */
  recoveryResult?: McpToolResult | null;
  binding: McpRequestBinding | null;
  stage: McpDispatchStage | null;
}

type Receipt = {
  digest: string;
  result?: McpToolResult;
  recoveryResult?: McpToolResult;
  binding?: McpRequestBinding;
  stage?: McpDispatchStage;
};

export type ReceiptClaim =
  | { kind: "fresh" }
  | { kind: "pending"; unfinishedAgeMs?: number; record?: McpReceiptRecord }
  | { kind: "replay"; result: McpToolResult; record?: McpReceiptRecord }
  | { kind: "conflict"; record?: McpReceiptRecord };

export interface McpReceiptStore {
  /** beforeClaim runs synchronously under the store lock, before any row is created. */
  claim(key: string, digest: string, retention: ReceiptRetention, binding?: McpRequestBinding, beforeClaim?: () => void): ReceiptClaim | Promise<ReceiptClaim>;
  complete(key: string, digest: string, result: McpToolResult, retention: ReceiptRetention): void | Promise<void>;
  /** Drop an unsettled claim so its `clientRequestId` can be used again
      (#1766). Only a claim this call still holds — same digest, no result
      recorded — is released; settled claims remain durable. Fenced seat
      retries are replaced atomically by claim. Optional so a minimal store keeps working: without it an unadmitted
      refusal is settled as before rather than silently stranding a claim. */
  release?(key: string, digest: string, unadmittedBinding?: McpRequestBinding): boolean | Promise<boolean>;
}

/**
 * The store surface original-key recovery needs (#1490). Every transition is
 * conditional on the row's current stage, so two processes racing over one
 * key can never both dispatch, and a late answer can never overwrite an
 * earlier terminal one.
 */
export interface McpRecoveryReceiptStore extends McpReceiptStore {
  /** Read one row without claiming it. */
  lookup(key: string): McpReceiptRecord | null | Promise<McpReceiptRecord | null>;
  /** `claimed` → `dispatching`. False means the attempt was closed by someone
      else first, and the caller must not dispatch. */
  markDispatching(key: string, digest: string, expectedBinding?: McpRequestBinding): boolean | Promise<boolean>;
  /** Fill an absent orchestrator recipient once, under the original claim owner. */
  bindCreatedTarget?(key: string, digest: string, binding: McpRequestBinding, identity: string): boolean | Promise<boolean>;
  /** `claimed` → `not-executed`, writing the terminal result. False means the
      row is no longer merely claimed (it was dispatched, or already closed). */
  fenceUndispatched(key: string, digest: string, result: McpToolResult, expectedBinding?: McpRequestBinding): boolean | Promise<boolean>;
  /** Writes the result only if none is recorded yet, and returns whatever the
      row holds afterwards — the first terminal answer always wins. Recovery
      may save stronger terminal evidence alongside an ordinary acceptance. */
  settle(key: string, digest: string, result: McpToolResult, stage?: "settled" | "not-executed", recovery?: boolean, expectedBinding?: McpRequestBinding): McpToolResult | Promise<McpToolResult>;
}

export interface ProjectStartReceiptStore extends McpRecoveryReceiptStore {
  updateProjectStart(key: string, digest: string, expected: McpRequestBinding, next: McpRequestBinding, assertCurrent: () => void): boolean | Promise<boolean>;
  pendingProjectStarts(at: number, after: string, limit: number): string[] | Promise<string[]>;
}

export function supportsProjectStart(store: McpReceiptStore): store is ProjectStartReceiptStore {
  const candidate = store as Partial<ProjectStartReceiptStore>;
  return supportsMcpRecovery(store) && typeof candidate.updateProjectStart === "function"
    && typeof candidate.pendingProjectStarts === "function";
}

function projectStartTransition(receipt: Receipt | undefined, digest: string, expected: McpRequestBinding,
  next: McpRequestBinding, assertCurrent: () => void): Receipt | null {
  if (!receipt || receipt.digest !== digest || receipt.result || !expected.projectStart || !next.projectStart
    || (receipt.stage !== "claimed" && receipt.stage !== "dispatching"
      && !(receipt.stage === "settled" && canRenewProjectStart(expected.projectStart, Date.now(), next.projectStart)
        && next.projectStart.nextAt !== null && next.projectStart.deadline > Date.now()
        && next.claimGeneration !== expected.claimGeneration))
    || expected.projectStart.operationId !== next.projectStart.operationId
    || JSON.stringify(receipt.binding) !== JSON.stringify(expected)) return null;
  assertCurrent();
  return { ...receipt, binding: next, stage: next.projectStart.nextAt === null ? "settled" : "dispatching" };
}

function pendingProjectStartKeys(entries: Iterable<[string, Receipt]>, at: number, after: string, limit: number): string[] {
  return Array.from(entries).filter(([key, receipt]) => {
    const due = receipt.binding?.projectStart?.nextAt;
    return key > after && due != null && due <= at;
  }).map(([key]) => key).sort().slice(0, limit);
}

export function supportsMcpRecovery(store: McpReceiptStore): store is McpRecoveryReceiptStore {
  const candidate = store as Partial<McpRecoveryReceiptStore>;
  return typeof candidate.lookup === "function"
    && typeof candidate.markDispatching === "function"
    && typeof candidate.fenceUndispatched === "function"
    && typeof candidate.settle === "function";
}

/** Only an atomic downstream negative fence licenses a same-key seat retry. */
function retryableSeatFence(result: McpToolResult | null | undefined): boolean {
  return result?.ok === false && result.toolName === "send_message_to_orchestrator"
    && result.details?.evidence === "seat-message-admission-fence"
    && result.details?.nextAction === "retry-same-key";
}

/** A new attempt replaces a fenced receipt under the same writer lock. Its
 * identity remains durable across a crash before the next dispatch marker. */
function reclaimFencedSeatClaim(receipt: Receipt | McpReceiptRecord | undefined, binding: McpRequestBinding | undefined, digest: string): boolean {
  const held = receipt?.binding;
  return !!receipt && !!held && !!binding && receipt.stage === "not-executed"
    && retryableSeatFence(receipt.recoveryResult ?? receipt.result)
    && held.toolName === "send_message_to_orchestrator" && binding.toolName === held.toolName
    && binding.clientRequestId === held.clientRequestId && sameCaller(held.caller, binding.caller)
    && !!held.target.identity?.startsWith("machine:") && JSON.stringify(binding.target) === JSON.stringify(held.target)
    && binding.downstreamKey === held.downstreamKey && binding.seatMessageDigest === digest
    && !!binding.seatMessageFence && binding.seatMessageFence !== held.seatMessageFence;
}

function dispatchedReceipt(receipt: Receipt): boolean {
  return receipt.stage === "dispatching";
}

/** Reclaim only affirmative zero-dispatch evidence, under the claim lock.
    A legacy row, a living/unverifiable owner or a dispatch marker is uncertain. */
function reclaimLocalClaim(receipt: Pick<McpReceiptRecord, "binding" | "stage" | "result"> | Receipt, binding?: McpRequestBinding): boolean {
  return binding?.localDispatch === true && receipt.binding?.localDispatch === true
    && receipt.stage === "claimed" && !receipt.result
    && processIdentityProvenDead(receipt.binding.owner);
}

/** All older writers already compare this field before changing a receipt.
 * Rotating it fences their late answers too; current readers compare args. */
function receiptStoreDigest(digest: string, binding?: McpRequestBinding): string {
  if (binding?.seatMessageDigest === undefined) return digest;
  if (binding.toolName !== "send_message_to_orchestrator" || !binding.seatMessageFence || !/^[a-f0-9-]{36}$/.test(binding.seatMessageFence)
    || !/^[a-f0-9]{64}$/.test(binding.seatMessageDigest)) throw new Error("invalid seat retry digest binding");
  return crypto.createHash("sha256").update(`seat-retry\0${digest}\0${binding.seatMessageFence}`).digest("hex");
}

function logicalReceiptDigest(receipt: Pick<Receipt, "digest" | "binding">): string {
  const digest = receipt.binding?.seatMessageDigest;
  if (digest === undefined) return receipt.digest;
  if (receiptStoreDigest(digest, receipt.binding) !== receipt.digest) throw new Error("invalid seat retry receipt digest");
  return digest;
}

function claimReceiptDigest(digest: string, binding?: McpRequestBinding): string {
  if (binding?.seatMessageDigest !== undefined && binding.seatMessageDigest !== digest) throw new Error("seat retry arguments contradict the binding");
  return receiptStoreDigest(digest, binding);
}

function recordOf(receipt: Receipt): McpReceiptRecord {
  return {
    digest: logicalReceiptDigest(receipt),
    result: receipt.result ?? null,
    ...(receipt.recoveryResult ? { recoveryResult: receipt.recoveryResult } : {}),
    binding: receipt.binding ?? null,
    stage: receipt.stage ?? (receipt.result ? "settled" : null),
  };
}

function terminalReceiptResult(result: McpToolResult | null | undefined): result is McpToolResult {
  return Boolean(result && (result.ok
    ? result.outcome === "settled" || result.settled === true
      || (result.toolName === "spawn_agent" && result.state === "settled")
    : result.details?.outcome === "settled" || result.details?.outcome === "not-executed" || result.details?.outcome === "history-expired"));
}

function receiptSettlement(
  receipt: Receipt,
  result: McpToolResult,
  stage: "settled" | "not-executed",
  recovery: boolean,
): { receipt: Receipt; result: McpToolResult } {
  if (recovery && !terminalReceiptResult(result)) throw new Error("MCP recovery requires terminal evidence");
  if (receipt.recoveryResult) return { receipt, result: receipt.recoveryResult };
  if (receipt.result) {
    if (recovery && !terminalReceiptResult(receipt.result) && receipt.stage !== "not-executed") {
      return { receipt: { ...receipt, recoveryResult: result, stage }, result };
    }
    return { receipt, result: receipt.result };
  }
  return { receipt: { ...receipt, result, stage }, result };
}

export class MemoryMcpReceiptStore implements McpRecoveryReceiptStore {
  private readonly receipts = new Map<string, Receipt>();

  updateProjectStart(...[key, digest, expected, next, assertCurrent]: Parameters<ProjectStartReceiptStore["updateProjectStart"]>): boolean {
    const updated = projectStartTransition(this.receipts.get(key), digest, expected, next, assertCurrent);
    if (!updated) return false;
    this.receipts.set(key, updated);
    return true;
  }

  pendingProjectStarts(at: number, after: string, limit: number): string[] {
    return pendingProjectStartKeys(this.receipts, at, after, limit);
  }

  claim(key: string, digest: string, _retention?: ReceiptRetention, binding?: McpRequestBinding, beforeClaim?: () => void): ReceiptClaim {
    beforeClaim?.();
    const receipt = this.receipts.get(key);
    if (!receipt || logicalReceiptDigest(receipt) === digest && (reclaimLocalClaim(receipt, binding) || reclaimFencedSeatClaim(receipt, binding, digest))) {
      this.receipts.set(key, { digest: claimReceiptDigest(digest, binding), ...(binding ? { binding, stage: "claimed" } : {}) });
      return { kind: "fresh" };
    }
    const record = recordOf(receipt);
    if (record.digest !== digest) return { kind: "conflict", record };
    return receipt.result ? { kind: "replay", result: receipt.result, record } : { kind: "pending", record };
  }

  complete(key: string, digest: string, result: McpToolResult): void {
    const receipt = this.receipts.get(key);
    if (!receipt || receipt.digest !== digest) throw new Error("MCP receipt ownership changed");
    this.receipts.set(key, { ...receipt, digest, result, stage: "settled" });
  }

  release(key: string, digest: string, unadmittedBinding?: McpRequestBinding): boolean {
    const receipt = this.receipts.get(key);
    if (!receipt || receipt.digest !== receiptStoreDigest(digest, unadmittedBinding) || receipt.result || receipt.recoveryResult
      || (unadmittedBinding && JSON.stringify(receipt.binding) !== JSON.stringify(unadmittedBinding))
      || (dispatchedReceipt(receipt)
      && (!unadmittedBinding || JSON.stringify(receipt.binding) !== JSON.stringify(unadmittedBinding)))) return false;
    this.receipts.delete(key);
    return true;
  }

  lookup(key: string): McpReceiptRecord | null {
    const receipt = this.receipts.get(key);
    return receipt ? recordOf(receipt) : null;
  }

  markDispatching(key: string, digest: string, expectedBinding?: McpRequestBinding): boolean {
    const receipt = this.receipts.get(key);
    if (!receipt || receipt.digest !== receiptStoreDigest(digest, expectedBinding) || receipt.stage !== "claimed" || receipt.result) return false;
    if (expectedBinding && JSON.stringify(receipt.binding) !== JSON.stringify(expectedBinding)) return false;
    this.receipts.set(key, { ...receipt, stage: "dispatching" });
    return true;
  }

  bindCreatedTarget(key: string, digest: string, binding: McpRequestBinding, identity: string): boolean {
    const receipt = this.receipts.get(key);
    const next = receipt?.digest === digest ? withCreatedTarget(receipt, binding, identity) : null;
    if (!next) return false;
    this.receipts.set(key, next);
    return true;
  }

  fenceUndispatched(key: string, digest: string, result: McpToolResult, expectedBinding?: McpRequestBinding): boolean {
    const receipt = this.receipts.get(key);
    if (!receipt || receipt.digest !== receiptStoreDigest(digest, expectedBinding) || receipt.stage !== "claimed" || receipt.result) return false;
    if (expectedBinding && JSON.stringify(receipt.binding) !== JSON.stringify(expectedBinding)) return false;
    this.receipts.set(key, { ...receipt, result, stage: "not-executed" });
    return true;
  }

  settle(key: string, digest: string, result: McpToolResult, stage: "settled" | "not-executed" = "settled", recovery = false, expectedBinding?: McpRequestBinding): McpToolResult {
    const receipt = this.receipts.get(key);
    if (!receipt || receipt.digest !== receiptStoreDigest(digest, expectedBinding)) throw new Error("MCP receipt ownership changed");
    if (expectedBinding && JSON.stringify(receipt.binding) !== JSON.stringify(expectedBinding)) throw new Error("MCP receipt attempt changed");
    const settled = receiptSettlement(receipt, result, stage, recovery);
    this.receipts.set(key, settled.receipt);
    return settled.result;
  }

}

/** Only the original dispatch owner may fill the absent recipient. A later
    seat rotation cannot replace a recipient already held by the receipt. */
function withCreatedTarget(receipt: Receipt | undefined, binding: McpRequestBinding, identity: string): Receipt | null {
  const held = receipt?.binding;
  if (!receipt || receipt.stage !== "dispatching" || receipt.result || receipt.recoveryResult
    || !held || held.toolName !== "send_message_to_orchestrator"
    || !/^conversation_[A-Za-z0-9_-]{1,128}$/.test(identity)
    || JSON.stringify(held) !== JSON.stringify(binding)) return null;
  return { ...receipt, binding: { ...held, target: { ...held.target, identity } } };
}

type ReceiptFile = {
  version: 2;
  readReceipts: Record<string, Receipt>;
  mutationReceipts: Record<string, Receipt>;
};

const FILE_RECEIPT_CAP = 500;
const SQLITE_READ_RECEIPT_BYTE_CAP = 8 * 1024 * 1024;
const SQLITE_BOUNDED_PENDING_TTL_MS = 60_000;
/**
 * How long a settled durable receipt keeps answering a repeat of its
 * clientRequestId, counted from settlement. A repeat comes from a caller that
 * lost an answer: the same turn retrying, or a conversation resumed after a
 * restart or a deploy. Fourteen days is twice the registry's own replay window
 * for a delivered send and equal to the delivery-progress terminal retention.
 * Unsettled claims (claimed, dispatching, legacy pending) are never expired:
 * interrupted-call recovery needs them for as long as they exist.
 */
export const MCP_SETTLED_RECEIPT_RETENTION_MS = 14 * 86_400_000;
/** Rows one retention transaction may examine. */
export const MCP_RECEIPT_RETENTION_BATCH = 500;
/** The one-time VACUUM that switches an older file to incremental vacuum runs
 * only when the live content is at most this size (16.5 s for 1.8 GB measured). */
export const MCP_RECEIPTS_COMPACTION_MAX_BYTES = 2 * 1024 ** 3;
const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;
type ReceiptLockOwner = { pid: number; startIdentity: string | null; token: string };
type ReceiptLockIdentity = { dev: number; ino: number };
type ReceiptLockObservation = {
  identity: ReceiptLockIdentity;
  mtimeMs: number;
  owner: ReceiptLockOwner | null;
  token: string | null;
};
type ReceiptRecoveryOwner = ReceiptLockOwner & {
  version: 1;
  epoch: number;
  targetDev: number;
  targetIno: number;
  targetToken: string | null;
};
type ReceiptRecoveryClaim = {
  owner: ReceiptRecoveryOwner;
  ownerPath: string;
};
type ReceiptRecoveryOwnerEntry = {
  owner: ReceiptRecoveryOwner;
  ownerPath: string;
};
type ReceiptRecoveryOwnerScan =
  | { kind: "owners"; entries: ReceiptRecoveryOwnerEntry[] }
  | { kind: "retry" };
type ReceiptRecoveryAttempt = "removed" | "blocked" | "retry";
type ReceiptRecoveryNamespaceState = "clear" | "blocked" | "retry";
type PendingRecoveryOwner = {
  pid: number;
  startIdentityTag: string | null;
};

// Append-only epochs provide one retirement owner without replacing a live
// claim. A successor publishes the next epoch only after the current owner dies.
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: string[]): boolean {
  const keys = Object.keys(value).sort();
  return keys.length === expected.length && keys.every((key, index) => key === expected[index]);
}

function receiptKeyParts(key: string): { toolName: McpToolName; requestId: string } | null {
  const separator = key.indexOf(":");
  if (separator <= 0) return null;
  const toolName = key.slice(0, separator).replace(/@[0-9a-f]{32}$/, "");
  const requestId = key.slice(separator + 1);
  if (!(MCP_TOOL_NAMES as readonly string[]).includes(toolName) || !requestId.trim()) return null;
  return { toolName: toolName as McpToolName, requestId };
}

function validReceiptResult(value: unknown, toolName: McpToolName, requestId: string): value is McpToolResult {
  if (!isRecord(value)
    || value.toolName !== toolName
    || value.clientRequestId !== requestId
    || typeof value.replayed !== "boolean") return false;
  if (value.ok === true) return true;
  return value.ok === false
    && typeof value.error === "string"
    && typeof value.code === "string"
    && typeof value.retryable === "boolean";
}

const RECEIPT_MEMBER_KEYS = ["binding", "digest", "recoveryResult", "result", "stage"] as const;
const DISPATCH_STAGES: ReadonlySet<string> = new Set<McpDispatchStage>(["claimed", "dispatching", "not-executed", "settled"]);

function isDispatchStage(value: unknown): value is McpDispatchStage {
  return typeof value === "string" && DISPATCH_STAGES.has(value);
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

export function validRequestBinding(value: unknown, toolName?: McpToolName, requestId?: string): value is McpRequestBinding {
  if (!isRecord(value) || value.version !== 1) return false;
  if (typeof value.toolName !== "string" || !(MCP_TOOL_NAMES as readonly string[]).includes(value.toolName)) return false;
  if (toolName !== undefined && value.toolName !== toolName) return false;
  if (typeof value.clientRequestId !== "string" || (requestId !== undefined && value.clientRequestId !== requestId)) return false;
  if (typeof value.downstreamKey !== "string" || !value.downstreamKey) return false;
  if (value.sendPayload !== undefined && (!isRecord(value.sendPayload)
    || typeof value.sendPayload.text !== "string" || !parseMessageOrigin(value.sendPayload.origin)
    || value.sendPayload.requesterRequestId !== undefined && typeof value.sendPayload.requesterRequestId !== "string")) return false;
  if (typeof value.claimedAt !== "string") return false;
  const { caller, target, owner } = value;
  if (!isRecord(caller) || !["root", "worker", "unidentified"].includes(String(caller.kind))
    || !nullableString(caller.conversationId) || !nullableString(caller.project)
    || (caller.nativeProof !== undefined && (typeof caller.nativeProof !== "string" || !caller.nativeProof || caller.nativeProof.length > 128))
    || (caller.predecessors !== undefined
      && (!Array.isArray(caller.predecessors)
        || caller.predecessors.length > 32
        || caller.predecessors.some((predecessor) => typeof predecessor !== "string" || !/^conversation_[A-Za-z0-9_-]{1,128}$/.test(predecessor))))) return false;
  if (caller.seatEpoch !== undefined && (!Number.isSafeInteger(caller.seatEpoch) || Number(caller.seatEpoch) < 1)) return false;
  if (value.spawnRegistry !== undefined && (value.toolName !== "spawn_agent" || typeof value.spawnRegistry !== "string"
    || !/^\d+:\d+$/.test(value.spawnRegistry) || !Number.isFinite(Date.parse(value.claimedAt)))) return false;
  if (!isRecord(target) || !nullableString(target.project) || !nullableString(target.identity)) return false;
  if (!isRecord(owner) || typeof owner.pid !== "number" || !nullableString(owner.startIdentity)
    || (owner.bootEpoch !== undefined && !nullableString(owner.bootEpoch))) return false;
  if (value.localDispatch !== undefined && value.localDispatch !== true) return false;
  if (value.taskAppendCaller !== undefined && (typeof value.taskAppendCaller !== "string" || !/^[0-9a-f]{64}$/.test(value.taskAppendCaller)
    || value.toolName !== "update_task" || value.localDispatch !== true || !value.claimGeneration)) return false;
  if (value.seatMessageFence !== undefined && (typeof value.seatMessageFence !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.seatMessageFence)
    || value.toolName !== "send_message_to_orchestrator" || !target.identity?.startsWith("machine:"))) return false;
  if (value.seatMessageDigest !== undefined && (typeof value.seatMessageDigest !== "string" || !/^[a-f0-9]{64}$/.test(value.seatMessageDigest)
    || !value.seatMessageFence || value.toolName !== "send_message_to_orchestrator")) return false;
  if (value.claimGeneration !== undefined && (typeof value.claimGeneration !== "string" || !value.claimGeneration)) return false;
  if (value.toolName === "start_project"
    ? !projectStartCheckpoint.safeParse(value.projectStart).success
    : value.projectStart !== undefined) return false;
  return true;
}

function validateReceiptRecord(
  value: unknown,
  retention?: ReceiptRetention,
): Record<string, Receipt> {
  if (!isRecord(value)) throw new Error("invalid MCP receipt file: receipt collection must be an object");
  const receipts: Record<string, Receipt> = {};
  for (const [key, candidate] of Object.entries(value)) {
    const parts = receiptKeyParts(key);
    if (!parts) throw new Error(`invalid MCP receipt file: invalid receipt key ${JSON.stringify(key)}`);
    if (!isRecord(candidate)
      || !hasExactKeys(candidate, RECEIPT_MEMBER_KEYS.filter((member) => member in candidate))
      || typeof candidate.digest !== "string"
      || !/^[0-9a-f]{64}$/i.test(candidate.digest)
      || ("result" in candidate && !validReceiptResult(candidate.result, parts.toolName, parts.requestId))
      || ("recoveryResult" in candidate && (!validReceiptResult(candidate.recoveryResult, parts.toolName, parts.requestId) || !terminalReceiptResult(candidate.recoveryResult)))
      || ("binding" in candidate && !validRequestBinding(candidate.binding, parts.toolName, parts.requestId))
      || ("stage" in candidate && !isDispatchStage(candidate.stage))) {
      throw new Error(`invalid MCP receipt file: invalid receipt ${JSON.stringify(key)}`);
    }
    const actualRetention: ReceiptRetention = MUTATING_MCP_TOOL_NAMES.has(parts.toolName) ? "durable" : "bounded";
    if (retention && actualRetention !== retention) {
      throw new Error(`invalid MCP receipt file: receipt ${JSON.stringify(key)} is in the wrong collection`);
    }
    receipts[key] = candidate as Receipt;
  }
  return receipts;
}

function readLockMetadata(lockPath: string): { owner: ReceiptLockOwner | null; token: string | null } {
  try {
    const value = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<ReceiptLockOwner>;
    const token = typeof value.token === "string" && value.token ? value.token : null;
    if (!Number.isInteger(value.pid) || (value.pid ?? 0) <= 0
      || !(value.startIdentity === null || typeof value.startIdentity === "string")
      || token === null) return { owner: null, token };
    return { owner: value as ReceiptLockOwner, token };
  } catch {
    return { owner: null, token: null };
  }
}

function sameLock(lockPath: string, identity: ReceiptLockIdentity): boolean {
  try {
    const current = fs.statSync(lockPath);
    return current.dev === identity.dev && current.ino === identity.ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function observeLock(lockPath: string): ReceiptLockObservation | null {
  try {
    const before = fs.statSync(lockPath);
    const metadata = readLockMetadata(lockPath);
    const after = fs.statSync(lockPath);
    if (before.dev !== after.dev || before.ino !== after.ino) return null;
    return {
      identity: { dev: after.dev, ino: after.ino },
      mtimeMs: after.mtimeMs,
      ...metadata,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function processOwnerAlive(owner: ReceiptLockOwner): boolean {
  if (!procBackend.pidAlive(owner.pid)) return false;
  if (owner.startIdentity === null) return true;
  const currentIdentity = procBackend.processIdentity(owner.pid);
  return currentIdentity === null || currentIdentity === owner.startIdentity;
}

function staleLock(observation: ReceiptLockObservation): boolean {
  if (observation.owner) return !processOwnerAlive(observation.owner);
  return Date.now() - observation.mtimeMs > LOCK_STALE_MS;
}

function recoveryOwnerPrefix(recoveryPath: string): string {
  return `${recoveryPath}.recovery-owner-`;
}

function waitForRetry(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** The clock a receipt-lock wait measures its deadline on, and the pause
    between its attempts. Production keeps the wall clock and a real timer; the
    lock harness swaps in a stepped clock so a whole 5 s wait is walked through
    exactly, on a count of pauses rather than a runner's speed (#1761). Lock
    staleness is always read against the real clock, because it is measured
    against a file's mtime. */
export interface ReceiptLockClock {
  now(): number;
  pause(milliseconds: number): Promise<void>;
}

const wallReceiptLockClock: ReceiptLockClock = { now: () => Date.now(), pause: waitForRetry };
let receiptLockClock: ReceiptLockClock = wallReceiptLockClock;

export function setReceiptLockClockForTests(clock: ReceiptLockClock | null): void {
  receiptLockClock = clock ?? wallReceiptLockClock;
}

function recoveryIdentityTag(identity: string | null): string {
  return identity === null
    ? "unknown"
    : crypto.createHash("sha256").update(identity).digest("hex").slice(0, 32);
}

function recoveryTargetTag(token: string | null): string {
  return token === null
    ? "unknown"
    : crypto.createHash("sha256").update(token).digest("hex").slice(0, 32);
}

function readRecoveryOwner(ownerPath: string): ReceiptRecoveryOwner {
  const value = JSON.parse(fs.readFileSync(ownerPath, "utf8")) as unknown;
  if (!isRecord(value)
    || value.version !== 1
    || !Number.isSafeInteger(value.epoch)
    || (value.epoch as number) < 0
    || !Number.isSafeInteger(value.pid)
    || (value.pid as number) <= 0
    || !(value.startIdentity === null || typeof value.startIdentity === "string")
    || typeof value.token !== "string"
    || !value.token
    || !Number.isSafeInteger(value.targetDev)
    || !Number.isSafeInteger(value.targetIno)
    || !(value.targetToken === null || typeof value.targetToken === "string")) {
    throw new Error("invalid MCP receipt recovery owner");
  }
  return value as ReceiptRecoveryOwner;
}

function recoveryOwnerTargets(owner: ReceiptRecoveryOwner, observation: ReceiptLockObservation): boolean {
  return owner.targetDev === observation.identity.dev
    && owner.targetIno === observation.identity.ino
    && owner.targetToken === observation.token;
}

function recoveryOwners(
  recoveryPath: string,
  observation: ReceiptLockObservation,
  deadline: number,
): ReceiptRecoveryOwnerScan {
  if (receiptLockClock.now() >= deadline) return { kind: "retry" };
  const directory = path.dirname(recoveryPath);
  const prefix = path.basename(recoveryOwnerPrefix(recoveryPath));
  let names: string[];
  try {
    names = fs.readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    try {
      fs.mkdirSync(directory, { recursive: true });
    } catch (mkdirError) {
      if ((mkdirError as NodeJS.ErrnoException).code !== "ENOENT") throw mkdirError;
    }
    return { kind: "retry" };
  }
  const entries: ReceiptRecoveryOwnerEntry[] = [];
  for (const entry of names) {
    if (!entry.startsWith(prefix)) continue;
    const epochText = entry.slice(prefix.length);
    if (!/^(?:0|[1-9][0-9]*)$/.test(epochText)) continue;
    const ownerPath = path.join(directory, entry);
    let owner: ReceiptRecoveryOwner;
    try {
      owner = readRecoveryOwner(ownerPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "retry" };
      throw error;
    }
    if (owner.epoch !== Number(epochText)) throw new Error("invalid MCP receipt recovery owner epoch");
    /* The namespace is named by the lock's inode, and an inode number is
       handed out again once its last link is gone. An entry for another token
       at the same inode belongs to another generation of the lock. Its
       retirement guards other files, so it neither owns nor blocks this one;
       the two share only the epoch names (`claimRecoveryOwnership`). */
    if (!recoveryOwnerTargets(owner, observation)) continue;
    entries.push({ owner, ownerPath });
  }
  entries.sort((left, right) => left.owner.epoch - right.owner.epoch);
  return { kind: "owners", entries };
}

/** The owners of this lock generation's retirement, or null when they cannot
    be read before the deadline. */
async function recoveryOwnersUntil(
  recoveryPath: string,
  observation: ReceiptLockObservation,
  deadline: number,
): Promise<ReceiptRecoveryOwnerEntry[] | null> {
  while (receiptLockClock.now() < deadline) {
    const scan = recoveryOwners(recoveryPath, observation, deadline);
    if (scan.kind === "owners") return scan.entries;
    await receiptLockClock.pause(Math.min(10, Math.max(1, deadline - receiptLockClock.now())));
  }
  return null;
}

function publishRecoveryOwner(
  recoveryPath: string,
  owner: ReceiptRecoveryOwner,
): string | null {
  const ownerPath = `${recoveryOwnerPrefix(recoveryPath)}${owner.epoch}`;
  const temporary = `${ownerPath}.pending-v1-${owner.pid}-${recoveryIdentityTag(owner.startIdentity)}-${recoveryTargetTag(owner.targetToken)}-${owner.token}`;
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(descriptor, JSON.stringify(owner));
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = null;
    try {
      fs.linkSync(temporary, ownerPath);
      return ownerPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
      throw error;
    }
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
    try {
      fs.unlinkSync(temporary);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

async function claimRecoveryOwnership(
  recoveryPath: string,
  observation: ReceiptLockObservation,
  deadline: number,
): Promise<ReceiptRecoveryClaim | "blocked" | "retry"> {
  const token = crypto.randomUUID();
  while (true) {
    const owners = await recoveryOwnersUntil(recoveryPath, observation, deadline);
    if (!owners) return "retry";
    const current = owners.at(-1)?.owner;
    if (current && processOwnerAlive(current)) return "blocked";
    const owner: ReceiptRecoveryOwner = {
      version: 1,
      epoch: (current?.epoch ?? -1) + 1,
      pid: process.pid,
      startIdentity: procBackend.processIdentity(process.pid),
      token,
      targetDev: observation.identity.dev,
      targetIno: observation.identity.ino,
      targetToken: observation.token,
    };
    const ownerPath = publishRecoveryOwner(recoveryPath, owner);
    if (ownerPath) return { owner, ownerPath };
    /* Another claimant published this epoch first. This generation's winner
       shows in the next scan. Another generation's holds only the name, and
       this claimant has published nothing while it waits, so no two
       generations ever wait on each other: a live one unlinks the name within
       its own retirement, a dead one only when residue cleanup retires it
       under its own target. */
    let holder: ReceiptRecoveryOwner;
    try {
      holder = readRecoveryOwner(`${recoveryOwnerPrefix(recoveryPath)}${owner.epoch}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (recoveryOwnerTargets(holder, observation)) continue;
    if (!processOwnerAlive(holder)) return "retry";
    await receiptLockClock.pause(Math.min(10, Math.max(1, deadline - receiptLockClock.now())));
  }
}

async function recoveryClaimCurrent(
  recoveryPath: string,
  observation: ReceiptLockObservation,
  claim: ReceiptRecoveryClaim,
  deadline: number,
): Promise<boolean> {
  const owners = await recoveryOwnersUntil(recoveryPath, observation, deadline);
  if (!owners) return false;
  const current = owners.at(-1);
  return current?.owner.token === claim.owner.token && current.ownerPath === claim.ownerPath;
}

function pendingRecoveryOwner(entry: string, prefix: string): PendingRecoveryOwner | null {
  if (!entry.startsWith(prefix)) return null;
  const suffix = entry.slice(prefix.length);
  const current = /^(?:0|[1-9][0-9]*)\.pending-v1-([1-9][0-9]*)-(unknown|[0-9a-f]{32})-(?:unknown|[0-9a-f]{32})-[0-9a-f-]{36}$/i.exec(suffix);
  if (current) {
    const pid = Number(current[1]);
    if (!Number.isSafeInteger(pid)) return null;
    return {
      pid,
      startIdentityTag: current[2] === "unknown" ? null : current[2]!.toLowerCase(),
    };
  }
  const legacy = /^(?:0|[1-9][0-9]*)\.pending-([1-9][0-9]*)-[0-9a-f-]{36}$/i.exec(suffix);
  if (!legacy) return null;
  const pid = Number(legacy[1]);
  return Number.isSafeInteger(pid) ? { pid, startIdentityTag: null } : null;
}

function pendingRecoveryOwnerAlive(owner: PendingRecoveryOwner): boolean {
  if (!procBackend.pidAlive(owner.pid)) return false;
  if (owner.startIdentityTag === null) return true;
  const currentIdentity = procBackend.processIdentity(owner.pid);
  return currentIdentity === null || recoveryIdentityTag(currentIdentity) === owner.startIdentityTag;
}

function removeDeadRecoveryOwnerAliases(
  recoveryPath: string,
): void {
  const directory = path.dirname(recoveryPath);
  const prefix = path.basename(recoveryOwnerPrefix(recoveryPath));
  let entries: string[];
  try {
    entries = fs.readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const owner = pendingRecoveryOwner(entry, prefix);
    if (!owner || pendingRecoveryOwnerAlive(owner)) continue;
    const ownerPath = path.join(directory, entry);
    try {
      fs.unlinkSync(ownerPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function recoveryPathsForLock(lockPath: string): string[] {
  const directory = path.dirname(lockPath);
  const prefix = `${path.basename(lockPath)}.`;
  const marker = ".recovering";
  let entries: string[];
  try {
    entries = fs.readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const paths = new Set<string>();
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const markerIndex = entry.indexOf(marker, prefix.length);
    if (markerIndex < 0) continue;
    const suffix = entry.slice(markerIndex + marker.length);
    if (suffix && !suffix.startsWith(".recovery-owner-")) continue;
    paths.add(path.join(directory, entry.slice(0, markerIndex + marker.length)));
  }
  return [...paths];
}

/** Every lock generation that left something in this namespace: the one the
    recovery link names and each one an owner entry targets. The generation
    with the newest epoch comes first. Its successor epoch is a name nobody
    holds, so residue retired in this order never meets an epoch name that
    another dead generation still has. */
function abandonedRecoveryObservations(recoveryPath: string): ReceiptLockObservation[] {
  const generations: Array<{ observation: ReceiptLockObservation; epoch: number }> = [];
  const linked = observeLock(recoveryPath);
  if (linked) generations.push({ observation: linked, epoch: -1 });
  const directory = path.dirname(recoveryPath);
  const prefix = path.basename(recoveryOwnerPrefix(recoveryPath));
  let entries: string[];
  try {
    entries = fs.readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const epochText = entry.slice(prefix.length);
    if (!/^(?:0|[1-9][0-9]*)$/.test(epochText)) continue;
    let owner: ReceiptRecoveryOwner;
    try {
      owner = readRecoveryOwner(path.join(directory, entry));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    if (owner.epoch !== Number(epochText)) throw new Error("invalid MCP receipt recovery owner epoch");
    const generation = generations.find(({ observation }) => recoveryOwnerTargets(owner, observation));
    if (generation) {
      generation.epoch = Math.max(generation.epoch, owner.epoch);
    } else {
      generations.push({
        observation: {
          identity: { dev: owner.targetDev, ino: owner.targetIno },
          mtimeMs: 0,
          owner: null,
          token: owner.targetToken,
        },
        epoch: owner.epoch,
      });
    }
  }
  return generations
    .sort((left, right) => right.epoch - left.epoch)
    .map(({ observation }) => observation);
}

function lockReferencesObservation(lockPath: string, observation: ReceiptLockObservation): boolean {
  return sameLock(lockPath, observation.identity)
    && readLockMetadata(lockPath).token === observation.token;
}

async function cleanupAbandonedRecoveryArtifacts(
  lockPath: string,
  deadline: number,
): Promise<ReceiptRecoveryNamespaceState> {
  for (const recoveryPath of recoveryPathsForLock(lockPath)) {
    removeDeadRecoveryOwnerAliases(recoveryPath);
    const observations = abandonedRecoveryObservations(recoveryPath);
    if (observations.length === 0) {
      if (recoveryPathsForLock(lockPath).includes(recoveryPath)) return "retry";
      continue;
    }
    for (const observation of observations) {
      if (lockReferencesObservation(lockPath, observation)) continue;
      const claim = await claimRecoveryOwnership(recoveryPath, observation, deadline);
      if (claim === "blocked" || claim === "retry") return claim;
      let cleaned = false;
      try {
        if (!await recoveryClaimCurrent(recoveryPath, observation, claim, deadline)
          || lockReferencesObservation(lockPath, observation)) return "retry";
        if (sameLock(recoveryPath, observation.identity)
          && readLockMetadata(recoveryPath).token === observation.token) {
          try {
            fs.unlinkSync(recoveryPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
      } finally {
        cleaned = await releaseRecoveryOwnership(recoveryPath, observation, claim, deadline);
      }
      if (!cleaned) return "retry";
    }
  }
  return "clear";
}

/** A claimant that gives up takes its own entry with it. Left behind, a live
    process's entry blocks every other claimant of this generation until that
    process exits. */
function withdrawRecoveryClaim(claim: ReceiptRecoveryClaim): void {
  try {
    if (readRecoveryOwner(claim.ownerPath).token === claim.owner.token) fs.unlinkSync(claim.ownerPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function releaseRecoveryOwnership(
  recoveryPath: string,
  observation: ReceiptLockObservation,
  claim: ReceiptRecoveryClaim,
  deadline: number,
): Promise<boolean> {
  const owners = await recoveryClaimCurrent(recoveryPath, observation, claim, deadline)
    ? await recoveryOwnersUntil(recoveryPath, observation, deadline)
    : null;
  if (!owners) {
    withdrawRecoveryClaim(claim);
    return false;
  }
  for (const { ownerPath } of owners.reverse()) {
    try {
      fs.unlinkSync(ownerPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  removeDeadRecoveryOwnerAliases(recoveryPath);
  return true;
}

async function removeObservedLock(
  lockPath: string,
  observation: ReceiptLockObservation,
  deadline: number,
): Promise<ReceiptRecoveryAttempt> {
  const recoveryPath = `${lockPath}.${observation.identity.dev}-${observation.identity.ino}.recovering`;
  const claim = await claimRecoveryOwnership(recoveryPath, observation, deadline);
  if (claim === "blocked" || claim === "retry") return claim;
  try {
    fs.linkSync(lockPath, recoveryPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return await releaseRecoveryOwnership(recoveryPath, observation, claim, deadline)
        ? "blocked"
        : "retry";
    }
    if (code !== "EEXIST") {
      await releaseRecoveryOwnership(recoveryPath, observation, claim, deadline);
      throw error;
    }
  }
  let outcome: ReceiptRecoveryAttempt = "blocked";
  try {
    const recoveryMetadata = readLockMetadata(recoveryPath);
    if (await recoveryClaimCurrent(recoveryPath, observation, claim, deadline)
      && sameLock(recoveryPath, observation.identity)
      && recoveryMetadata.token === observation.token
      && sameLock(lockPath, observation.identity)
      && readLockMetadata(lockPath).token === observation.token) {
      try {
        fs.unlinkSync(lockPath);
        outcome = "removed";
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  } finally {
    if (sameLock(recoveryPath, observation.identity)
      && readLockMetadata(recoveryPath).token === observation.token) {
      try {
        fs.unlinkSync(recoveryPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (!await releaseRecoveryOwnership(recoveryPath, observation, claim, deadline)) {
      outcome = "retry";
    }
  }
  return outcome;
}

async function waitForLockRetry(deadline: number): Promise<void> {
  if (receiptLockClock.now() >= deadline) throw new Error("MCP receipt store is busy");
  await receiptLockClock.pause(Math.min(10, Math.max(1, deadline - receiptLockClock.now())));
}

async function withFileLock<T>(filePath: string, operation: () => T): Promise<T> {
  const lockPath = `${filePath}.lock`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const deadline = receiptLockClock.now() + LOCK_WAIT_MS;
  const owner: ReceiptLockOwner = {
    pid: process.pid,
    startIdentity: procBackend.processIdentity(process.pid),
    token: crypto.randomUUID(),
  };
  while (true) {
    const namespaceState = await cleanupAbandonedRecoveryArtifacts(lockPath, deadline);
    if (namespaceState !== "clear") {
      await waitForLockRetry(deadline);
      continue;
    }
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      let observation: ReceiptLockObservation | null = null;
      try {
        fs.writeFileSync(fd, JSON.stringify(owner));
        fs.fsyncSync(fd);
        const stat = fs.fstatSync(fd);
        observation = {
          identity: { dev: stat.dev, ino: stat.ino },
          mtimeMs: stat.mtimeMs,
          owner,
          token: owner.token,
        };
        return operation();
      } finally {
        fs.closeSync(fd);
        if (observation) {
          const retirementDeadline = receiptLockClock.now() + LOCK_WAIT_MS;
          let retired = await removeObservedLock(lockPath, observation, retirementDeadline);
          /* A retirement that could not claim found another generation's dead
             owner on its epoch name. Residue cleanup retires that owner; no
             outer loop comes back here to do it. */
          while (retired === "retry" && receiptLockClock.now() < retirementDeadline) {
            if (await cleanupAbandonedRecoveryArtifacts(lockPath, retirementDeadline) !== "clear") {
              await receiptLockClock.pause(Math.min(10, Math.max(1, retirementDeadline - receiptLockClock.now())));
            }
            retired = await removeObservedLock(lockPath, observation, retirementDeadline);
          }
          if (retired === "retry"
            || (retired !== "removed"
              && sameLock(lockPath, observation.identity)
              && readLockMetadata(lockPath).token === observation.token)) {
            throw new Error("MCP receipt lock retirement timed out");
          }
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
      } else if (code !== "EEXIST") {
        throw error;
      }
      const observation = observeLock(lockPath);
      if (observation && staleLock(observation)
        && await removeObservedLock(lockPath, observation, deadline) === "removed") continue;
      await waitForLockRetry(deadline);
    }
  }
}

function readReceiptFile(filePath: string): ReceiptFile {
  let serialized: string;
  try {
    serialized = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 2, readReceipts: {}, mutationReceipts: {} };
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch (error) {
    throw new Error("invalid MCP receipt file: invalid JSON", { cause: error });
  }
  if (!isRecord(parsed) || !Number.isInteger(parsed.version)) {
    throw new Error("invalid MCP receipt file: root must contain an integer version");
  }
  if (parsed.version === 2) {
    if (!hasExactKeys(parsed, ["mutationReceipts", "readReceipts", "version"])) {
      throw new Error("invalid MCP receipt file: invalid v2 members");
    }
    const readReceipts = validateReceiptRecord(parsed.readReceipts, "bounded");
    const mutationReceipts = validateReceiptRecord(parsed.mutationReceipts, "durable");
    if (Object.keys(readReceipts).some((key) => key in mutationReceipts)) {
      throw new Error("invalid MCP receipt file: duplicate receipt key");
    }
    return { version: 2, readReceipts, mutationReceipts };
  }
  if (parsed.version === 1) {
    if (!hasExactKeys(parsed, ["receipts", "version"])) {
      throw new Error("invalid MCP receipt file: invalid v1 members");
    }
    const receipts = validateReceiptRecord(parsed.receipts);
    const readReceipts: Record<string, Receipt> = {};
    const mutationReceipts: Record<string, Receipt> = {};
    for (const [key, receipt] of Object.entries(receipts)) {
      const parts = receiptKeyParts(key)!;
      const target = MUTATING_MCP_TOOL_NAMES.has(parts.toolName) ? mutationReceipts : readReceipts;
      target[key] = receipt;
    }
    return { version: 2, readReceipts, mutationReceipts };
  }
  throw new Error(`unsupported MCP receipt file version: ${String(parsed.version)}`);
}

function writeReceiptFile(filePath: string, state: ReceiptFile): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, filePath);
}

export class FileMcpReceiptStore implements McpRecoveryReceiptStore {
  constructor(private readonly filePath: string) {}

  updateProjectStart(...[key, digest, expected, next, assertCurrent]: Parameters<ProjectStartReceiptStore["updateProjectStart"]>): Promise<boolean> {
    return this.transition(key, digest, receipt => projectStartTransition(receipt, digest, expected, next, assertCurrent));
  }

  pendingProjectStarts(at: number, after: string, limit: number): Promise<string[]> {
    return withFileLock(this.filePath, () => pendingProjectStartKeys(Object.entries(readReceiptFile(this.filePath).mutationReceipts), at, after, limit));
  }

  async claim(key: string, digest: string, retention: ReceiptRetention, binding?: McpRequestBinding, beforeClaim?: () => void): Promise<ReceiptClaim> {
    return withFileLock(this.filePath, () => {
      beforeClaim?.();
      const state = readReceiptFile(this.filePath);
      const receipt = state.mutationReceipts[key] ?? state.readReceipts[key];
      if (receipt && !(logicalReceiptDigest(receipt) === digest && (reclaimLocalClaim(receipt, binding) || reclaimFencedSeatClaim(receipt, binding, digest)))) {
        const record = recordOf(receipt);
        if (record.digest !== digest) return { kind: "conflict", record };
        return receipt.result ? { kind: "replay", result: receipt.result, record } : { kind: "pending", record };
      }
      const target = retention === "durable" ? state.mutationReceipts : state.readReceipts;
      target[key] = { digest: claimReceiptDigest(digest, binding), ...(binding ? { binding, stage: "claimed" as const } : {}) };
      const keys = Object.keys(state.readReceipts);
      for (const expired of keys.slice(0, Math.max(0, keys.length - FILE_RECEIPT_CAP))) delete state.readReceipts[expired];
      writeReceiptFile(this.filePath, state);
      return { kind: "fresh" };
    });
  }

  async complete(key: string, digest: string, result: McpToolResult, retention: ReceiptRetention): Promise<void> {
    await withFileLock(this.filePath, () => {
      const state = readReceiptFile(this.filePath);
      const receipt = state.mutationReceipts[key] ?? state.readReceipts[key];
      if (!receipt || receipt.digest !== digest) throw new Error("MCP receipt ownership changed");
      const settled: Receipt = { ...receipt, digest, result, stage: "settled" };
      if (retention === "durable") {
        delete state.readReceipts[key];
        state.mutationReceipts[key] = settled;
      } else if (state.mutationReceipts[key]) {
        state.mutationReceipts[key] = settled;
      } else {
        state.readReceipts[key] = settled;
      }
      writeReceiptFile(this.filePath, state);
    });
  }

  async release(key: string, digest: string, unadmittedBinding?: McpRequestBinding): Promise<boolean> {
    return withFileLock(this.filePath, () => {
      const state = readReceiptFile(this.filePath);
      const receipt = state.mutationReceipts[key] ?? state.readReceipts[key];
      if (!receipt || receipt.digest !== receiptStoreDigest(digest, unadmittedBinding) || receipt.result || receipt.recoveryResult
        || (unadmittedBinding && JSON.stringify(receipt.binding) !== JSON.stringify(unadmittedBinding))
        || (dispatchedReceipt(receipt)
        && (!unadmittedBinding || JSON.stringify(receipt.binding) !== JSON.stringify(unadmittedBinding)))) return false;
      delete state.mutationReceipts[key];
      delete state.readReceipts[key];
      writeReceiptFile(this.filePath, state);
      return true;
    });
  }

  async lookup(key: string): Promise<McpReceiptRecord | null> {
    return withFileLock(this.filePath, () => {
      const state = readReceiptFile(this.filePath);
      const receipt = state.mutationReceipts[key] ?? state.readReceipts[key];
      return receipt ? recordOf(receipt) : null;
    });
  }

  private async transition(
    key: string,
    digest: string,
    apply: (receipt: Receipt | undefined) => Receipt | null,
  ): Promise<boolean> {
    return withFileLock(this.filePath, () => {
      const state = readReceiptFile(this.filePath);
      const receipt = state.mutationReceipts[key] ?? state.readReceipts[key];
      if (receipt && receipt.digest !== digest) return false;
      const next = apply(receipt);
      if (!next) return false;
      delete state.readReceipts[key];
      state.mutationReceipts[key] = next;
      writeReceiptFile(this.filePath, state);
      return true;
    });
  }

  markDispatching(key: string, digest: string, expectedBinding?: McpRequestBinding): Promise<boolean> {
    return this.transition(key, receiptStoreDigest(digest, expectedBinding), (receipt) =>
      receipt && receipt.stage === "claimed" && !receipt.result
        && (!expectedBinding || JSON.stringify(receipt.binding) === JSON.stringify(expectedBinding)) ? { ...receipt, stage: "dispatching" } : null);
  }

  bindCreatedTarget(key: string, digest: string, binding: McpRequestBinding, identity: string): Promise<boolean> {
    return this.transition(key, digest, (receipt) => withCreatedTarget(receipt, binding, identity));
  }

  fenceUndispatched(key: string, digest: string, result: McpToolResult, expectedBinding?: McpRequestBinding): Promise<boolean> {
    return this.transition(key, receiptStoreDigest(digest, expectedBinding), (receipt) =>
      receipt && receipt.stage === "claimed" && !receipt.result
        && (!expectedBinding || JSON.stringify(receipt.binding) === JSON.stringify(expectedBinding)) ? { ...receipt, result, stage: "not-executed" } : null);
  }

  async settle(key: string, digest: string, result: McpToolResult, stage: "settled" | "not-executed" = "settled", recovery = false, expectedBinding?: McpRequestBinding): Promise<McpToolResult> {
    return withFileLock(this.filePath, () => {
      const state = readReceiptFile(this.filePath);
      const receipt = state.mutationReceipts[key] ?? state.readReceipts[key];
      if (!receipt || receipt.digest !== receiptStoreDigest(digest, expectedBinding)) throw new Error("MCP receipt ownership changed");
      if (expectedBinding && JSON.stringify(receipt.binding) !== JSON.stringify(expectedBinding)) throw new Error("MCP receipt attempt changed");
      const settled = receiptSettlement(receipt, result, stage, recovery);
      if (settled.receipt !== receipt) {
        delete state.readReceipts[key];
        state.mutationReceipts[key] = settled.receipt;
        writeReceiptFile(this.filePath, state);
      }
      return settled.result;
    });
  }

}

type StoredSqliteReceipt = {
  digest: string;
  result_json: string | null;
  recovery_result_json: string | null;
  claimed_at: number;
  binding_json: string | null;
  stage: string | null;
};

export interface SqliteMcpReceiptStoreOptions {
  /** Open a prepared database without running startup maintenance. */
  preparedOnly?: boolean;
  /** Async callers use zero-timeout attempts and yield between retries. */
  busyTimeoutMs?: number;
  legacyFilePath?: string;
  readReceiptCountCap?: number;
  readReceiptByteCap?: number;
  boundedPendingTtlMs?: number;
  now?: () => number;
}

const openSeatSpawns = `receipt_key GLOB 'spawn_agent:*' AND stage IN ('claimed','dispatching')
  AND result_json IS NULL AND binding_json IS NOT NULL`;
const spawnProject = "CASE WHEN json_valid(binding_json) THEN json_extract(binding_json,'$.caller.project') END";
const receiptIndexes = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS mcp_open_project_spawns ON mcp_receipts(${spawnProject},sequence) WHERE ${openSeatSpawns}`,
  `CREATE INDEX IF NOT EXISTS mcp_receipts_retention_sequence
        ON mcp_receipts(retention, sequence)`,
]);
const projectStartReceiptIndexes = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS mcp_project_start_id ON mcp_receipts(json_extract(binding_json, '$.projectStart.operationId'))
    WHERE receipt_key GLOB 'start_project@*'`,
  `CREATE INDEX IF NOT EXISTS mcp_project_start_pending ON mcp_receipts(receipt_key, json_extract(binding_json, '$.projectStart.nextAt'))
    WHERE receipt_key GLOB 'start_project@*' AND stage IN ('claimed', 'dispatching')`,
]);

export class McpReceiptsNotReadyError extends Error {
  constructor() {
    super("MCP receipts are not ready. Start or restart the Viewer to prepare the receipts database, then retry the call.");
    this.name = "McpReceiptsNotReadyError";
  }
}

/** Readiness is checked before journal pragmas or any schema write, including
 * after an activation fallback replaces the file beneath an MCP connection. */
function assertReceiptsPrepared(db: BunDatabase): void {
  const objects = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master").all().map(row => row.name));
  const columns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(mcp_receipts)").all().map(row => row.name));
  const meta = new Set(db.query<{ name: string }, []>("PRAGMA table_info(mcp_receipt_meta)").all().map(row => row.name));
  if (!objects.has("mcp_receipts") || !objects.has("mcp_receipt_meta") || !receiptIndexes.ready(objects)
    || !["sequence", "receipt_key", "digest", "retention", "result_json", "storage_bytes", "claimed_at", "binding_json", "stage", "recovery_result_json"].every(name => columns.has(name))
    || !["key", "value"].every(name => meta.has(name))) throw new McpReceiptsNotReadyError();
}

/**
 * Keyed durable receipts for the production MCP server.
 *
 * One row carries one idempotency claim. Reads therefore touch one indexed row;
 * durable mutations survive restarts without sharing a retention budget with
 * large read responses. The legacy JSON import is validated by the same parser
 * as the legacy adapter and committed atomically with its import marker.
 *
 * `claimed_at` holds the claim time while a row is unsettled and the
 * settlement time once it is settled; settled durable rows expire
 * {@link MCP_SETTLED_RECEIPT_RETENTION_MS} after it (`src/lib/mcp/receiptRetention.ts`).
 */
export class SqliteMcpReceiptStore implements McpRecoveryReceiptStore {
  private readonly db: BunDatabase;
  private readonly readReceiptCountCap: number;
  private readonly readReceiptByteCap: number;
  private readonly boundedPendingTtlMs: number;
  private readonly now: () => number;
  /** Opened by the owner that prepares the schema; only it may run retention. */
  private readonly prepared: boolean;

  updateProjectStart(...[key, digest, expected, next, assertCurrent]: Parameters<ProjectStartReceiptStore["updateProjectStart"]>): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.selectRow(key);
      const record = row && this.recordOfRow(key, row);
      const updated = projectStartTransition(record ? {
        digest: record.digest, binding: record.binding ?? undefined, result: record.result ?? undefined,
        stage: record.stage ?? undefined,
      } : undefined, digest, expected, next, assertCurrent);
      if (updated) {
        const json = JSON.stringify(next);
        this.db.query("UPDATE mcp_receipts SET binding_json = ?, stage = ?, storage_bytes = ? WHERE receipt_key = ?")
          .run(json, updated.stage!, this.storageBytes(key, digest, null, json), key);
      }
      this.db.exec("COMMIT");
      return updated !== null;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  pendingProjectStarts(at: number, after: string, limit: number): string[] {
    return this.db.query<{ receipt_key: string }, [string, number, number]>(`
      SELECT receipt_key FROM mcp_receipts
      WHERE receipt_key GLOB 'start_project@*' AND stage IN ('claimed', 'dispatching')
        AND receipt_key > ? AND json_extract(binding_json, '$.projectStart.nextAt') <= ?
      ORDER BY receipt_key LIMIT ?
    `).all(after, at, limit).map(row => row.receipt_key);
  }

  constructor(readonly filename: string, options: SqliteMcpReceiptStoreOptions = {}) {
    const prepare = !options.preparedOnly && mayRunStateStartupMutation(path.dirname(filename));
    this.prepared = prepare;
    if (prepare) fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
    if (!sqlite) throw new Error("SQLite MCP receipts require the Bun runtime");
    /* Bound to the file at its name: a receipt store the activation fallback
       replaced is reopened (with its schema), never written through the moved
       handle. The journal mode cannot change inside a transaction, so these
       pragmas run before the schema transaction. */
    this.db = openCurrentDatabase(filename, () => {
      // A consumer never creates a file, even when the Viewer has not started
      // or a durability swap left the name absent. SQLite readwrite omits CREATE.
      if (!prepare && !fs.existsSync(filename)) throw new McpReceiptsNotReadyError();
      let db: BunDatabase;
      try {
        db = observeSqlite(new sqlite.Database(filename, prepare
          ? { create: true, strict: true } : { create: false, readwrite: true, strict: true }), "mcp-receipts");
      } catch (error) {
        // The name may disappear between the existence check and SQLite open.
        if (!prepare && (error as { code?: string }).code === "SQLITE_CANTOPEN") throw new McpReceiptsNotReadyError();
        throw error;
      }
      try {
        db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(options.busyTimeoutMs ?? 5000))}`);
        if (!prepare) {
          assertReceiptsPrepared(db);
          // These settings affect this connection only. WAL and vacuum mode
          // belong to the Viewer's preparation, never an MCP startup attempt.
          db.exec("PRAGMA synchronous = FULL");
          return db;
        }
        // Effective only before the first write, which the WAL switch below
        // is; on an existing file it changes nothing (see compactOnce).
        db.exec("PRAGMA auto_vacuum = INCREMENTAL");
        const walEnabled = () => db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode === "wal";
        if (!walEnabled()) {
          try { db.exec("PRAGMA journal_mode = WAL"); }
          catch (error) {
            // A concurrent opener can finish the mode switch while this
            // connection's read-to-write upgrade is refused immediately.
            if (!stateDatabaseBusy(error) || !walEnabled()) throw error;
          }
        }
        db.exec("PRAGMA synchronous = FULL");
        db.exec("PRAGMA journal_size_limit = 67108864");
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    }, { reopened: () => { if (prepare) this.initializeSchema(); } });
    this.readReceiptCountCap = Math.max(1, Math.floor(options.readReceiptCountCap ?? FILE_RECEIPT_CAP));
    this.readReceiptByteCap = Math.max(1, Math.floor(options.readReceiptByteCap ?? SQLITE_READ_RECEIPT_BYTE_CAP));
    this.boundedPendingTtlMs = Math.max(1, Math.floor(options.boundedPendingTtlMs ?? SQLITE_BOUNDED_PENDING_TTL_MS));
    this.now = options.now ?? Date.now;
    try {
      if (prepare) {
        this.initializeSchema();
        this.importLegacyFile(options.legacyFilePath);
        this.db.exec("BEGIN IMMEDIATE");
        try {
          this.pruneBoundedReceipts(this.now());
          this.db.exec("COMMIT");
        } catch (error) {
          try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
          throw error;
        }
        this.secureFiles();
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  claim(key: string, digest: string, retention: ReceiptRetention, binding?: McpRequestBinding, beforeClaim?: () => void): ReceiptClaim {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      beforeClaim?.();
      const now = this.now();
      this.pruneBoundedReceipts(now);
      const receipt = this.selectRow(key);
      if (receipt && binding && this.recordOfRow(key, receipt).digest === digest
        && (reclaimLocalClaim(this.recordOfRow(key, receipt), binding) || reclaimFencedSeatClaim(this.recordOfRow(key, receipt), binding, digest))) {
        const bindingJson = JSON.stringify(binding);
        this.db.query("UPDATE mcp_receipts SET digest = ?, binding_json = ?, claimed_at = ?, storage_bytes = ?, result_json = NULL, recovery_result_json = NULL, stage = 'claimed' WHERE receipt_key = ?")
          .run(claimReceiptDigest(digest, binding), bindingJson, now, this.storageBytes(key, digest, null, bindingJson), key);
        this.db.exec("COMMIT");
        return { kind: "fresh" };
      }
      if (receipt) {
        this.db.exec("COMMIT");
        const record = this.recordOfRow(key, receipt);
        if (record.digest !== digest) return { kind: "conflict", record };
        if (receipt.result_json === null) {
          return { kind: "pending", unfinishedAgeMs: Math.max(0, now - receipt.claimed_at), record };
        }
        return { kind: "replay", result: record.result!, record };
      }
      const bindingJson = binding ? JSON.stringify(binding) : null;
      const storageBytes = this.storageBytes(key, digest, null, bindingJson);
      this.db.query<unknown, [string, string, ReceiptRetention, number, number, string | null, string | null]>(`
        INSERT INTO mcp_receipts(receipt_key, digest, retention, result_json, storage_bytes, claimed_at, binding_json, stage)
        VALUES (?, ?, ?, NULL, ?, ?, ?, ?)
      `).run(key, claimReceiptDigest(digest, binding), retention, storageBytes, now, bindingJson, binding ? "claimed" : null);
      this.pruneBoundedReceipts(now);
      this.db.exec("COMMIT");
      return { kind: "fresh" };
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  complete(key: string, digest: string, result: McpToolResult, retention: ReceiptRetention): void {
    const resultJson = JSON.stringify(result);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const receipt = this.db.query<Pick<StoredSqliteReceipt, "digest" | "binding_json"> & { retention: ReceiptRetention }, [string]>(`
        SELECT digest, retention, binding_json
        FROM mcp_receipts
        WHERE receipt_key = ?
      `).get(key);
      if (!receipt || receipt.digest !== digest) throw new Error("MCP receipt ownership changed");
      const effectiveRetention = receipt.retention === "durable" ? "durable" : retention;
      const storageBytes = this.storageBytes(key, digest, resultJson, receipt.binding_json);
      this.db.query<unknown, [ReceiptRetention, string, number, number, string]>(`
        UPDATE mcp_receipts
        SET retention = ?, result_json = ?, storage_bytes = ?, stage = 'settled', claimed_at = ?
        WHERE receipt_key = ?
      `).run(effectiveRetention, resultJson, storageBytes, this.now(), key);
      this.pruneBoundedReceipts(this.now());
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  release(key: string, digest: string, unadmittedBinding?: McpRequestBinding): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const receipt = this.db.query<Pick<StoredSqliteReceipt, "digest" | "result_json" | "recovery_result_json" | "stage" | "binding_json">, [string]>(`
        SELECT digest, result_json, recovery_result_json, stage, binding_json
        FROM mcp_receipts
        WHERE receipt_key = ?
      `).get(key);
      const releasable = Boolean(receipt) && receipt!.digest === receiptStoreDigest(digest, unadmittedBinding)
        && receipt!.result_json === null && receipt!.recovery_result_json === null
        && (!unadmittedBinding || receipt!.binding_json === JSON.stringify(unadmittedBinding))
        && (receipt!.stage !== "dispatching" || (!!unadmittedBinding && receipt!.binding_json === JSON.stringify(unadmittedBinding)));
      if (releasable) this.db.query<unknown, [string]>("DELETE FROM mcp_receipts WHERE receipt_key = ?").run(key);
      this.db.exec("COMMIT");
      return releasable;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  lookup(key: string): McpReceiptRecord | null {
    const receipt = this.selectRow(key);
    return receipt ? this.recordOfRow(key, receipt) : null;
  }

  markDispatching(key: string, digest: string, expectedBinding?: McpRequestBinding): boolean {
    const bindingJson = expectedBinding ? JSON.stringify(expectedBinding) : null;
    return this.db.query<unknown, [string, string, string | null, string | null]>(`
      UPDATE mcp_receipts SET stage = 'dispatching'
      WHERE receipt_key = ? AND digest = ? AND stage = 'claimed' AND result_json IS NULL
        AND (? IS NULL OR binding_json = ?)
    `).run(key, receiptStoreDigest(digest, expectedBinding), bindingJson, bindingJson).changes === 1;
  }

  bindCreatedTarget(key: string, digest: string, binding: McpRequestBinding, identity: string): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.selectRow(key);
      const record = row ? this.recordOfRow(key, row) : null;
      const next = record?.digest === digest ? withCreatedTarget({
        digest, binding: record.binding ?? undefined, stage: record.stage ?? undefined,
        result: record.result ?? undefined, recoveryResult: record.recoveryResult ?? undefined,
      }, binding, identity) : null;
      if (next) {
        const bindingJson = JSON.stringify(next.binding);
        this.db.query(`UPDATE mcp_receipts SET binding_json = ?, storage_bytes = ? WHERE receipt_key = ?`)
          .run(bindingJson, this.storageBytes(key, digest, null, bindingJson), key);
      }
      this.db.exec("COMMIT");
      return next !== null;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  fenceUndispatched(key: string, digest: string, result: McpToolResult, expectedBinding?: McpRequestBinding): boolean {
    const resultJson = JSON.stringify(result);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const receipt = this.selectRow(key);
      if (!receipt || receipt.digest !== receiptStoreDigest(digest, expectedBinding) || receipt.stage !== "claimed" || receipt.result_json !== null
        || (expectedBinding && receipt.binding_json !== JSON.stringify(expectedBinding))) {
        this.db.exec("COMMIT");
        return false;
      }
      this.db.query<unknown, [string, number, number, string]>(`
        UPDATE mcp_receipts
        SET result_json = ?, storage_bytes = ?, stage = 'not-executed', retention = 'durable', claimed_at = ?
        WHERE receipt_key = ?
      `).run(resultJson, this.storageBytes(key, digest, resultJson, receipt.binding_json), this.now(), key);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  settle(key: string, digest: string, result: McpToolResult, stage: "settled" | "not-executed" = "settled", recovery = false, expectedBinding?: McpRequestBinding): McpToolResult {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.selectRow(key);
      if (!row || row.digest !== receiptStoreDigest(digest, expectedBinding)) throw new Error("MCP receipt ownership changed");
      const record = this.recordOfRow(key, row);
      if (expectedBinding && JSON.stringify(record.binding) !== JSON.stringify(expectedBinding)) throw new Error("MCP receipt attempt changed");
      const receipt: Receipt = {
        digest, ...(record.result ? { result: record.result } : {}),
        ...(record.recoveryResult ? { recoveryResult: record.recoveryResult } : {}),
        ...(record.stage ? { stage: record.stage } : {}),
      };
      const settled = receiptSettlement(receipt, result, stage, recovery);
      if (settled.receipt !== receipt) {
        const resultJson = settled.receipt.result ? JSON.stringify(settled.receipt.result) : null;
        const recoveryJson = settled.receipt.recoveryResult ? JSON.stringify(settled.receipt.recoveryResult) : null;
        this.db.query<unknown, [string | null, string | null, number, string | null, number, string]>(`
          UPDATE mcp_receipts
          SET result_json = ?, recovery_result_json = ?, storage_bytes = ?, stage = ?, retention = 'durable', claimed_at = ?
          WHERE receipt_key = ?
        `).run(resultJson, recoveryJson,
          this.storageBytes(key, digest, resultJson, row.binding_json, recoveryJson), settled.receipt.stage ?? null, this.now(), key);
      }
      this.db.exec("COMMIT");
      return settled.result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  openSeatSpawns(project: string, after: number, limit: number) {
    return this.db.query<{ sequence: number; receipt_key: string; binding_json: string; stage: string }, [string, number, number]>(
      `SELECT sequence,receipt_key,binding_json,stage FROM mcp_receipts
       WHERE ${openSeatSpawns} AND ${spawnProject}=? AND sequence>? ORDER BY sequence LIMIT ?`
    ).all(project, after, limit).map(row => {
      const binding: unknown = parseSqliteJson(row.binding_json, this.db);
      if (!validRequestBinding(binding, "spawn_agent", row.receipt_key.slice("spawn_agent:".length))) throw new Error("invalid spawn claim");
      return { sequence: row.sequence, binding, stage: row.stage };
    });
  }

  private selectRow(key: string): StoredSqliteReceipt | null {
    return this.db.query<StoredSqliteReceipt, [string]>(`
      SELECT digest, result_json, recovery_result_json, claimed_at, binding_json, stage
      FROM mcp_receipts
      WHERE receipt_key = ?
    `).get(key);
  }

  private recordOfRow(key: string, receipt: StoredSqliteReceipt): McpReceiptRecord {
    const parts = receiptKeyParts(key);
    let binding: McpRequestBinding | null = null;
    if (receipt.binding_json !== null) {
      let parsed: unknown;
      try {
        parsed = parseSqliteJson(receipt.binding_json, this.db);
      } catch (error) {
        throw new Error("invalid MCP receipt database binding JSON", { cause: error });
      }
      if (!validRequestBinding(parsed, parts?.toolName, parts?.requestId)) throw new Error("invalid MCP receipt database binding");
      binding = parsed;
    }
    const recoveryResult = receipt.recovery_result_json === null ? null : this.parseResult(key, receipt.recovery_result_json);
    if (recoveryResult && !terminalReceiptResult(recoveryResult)) throw new Error("invalid MCP terminal recovery result");
    return {
      digest: logicalReceiptDigest({ digest: receipt.digest, binding: binding ?? undefined }),
      ...(recoveryResult ? { recoveryResult } : {}),
      result: receipt.result_json === null ? null : this.parseResult(key, receipt.result_json),
      binding,
      stage: isDispatchStage(receipt.stage) ? receipt.stage : receipt.result_json === null ? null : "settled",
    };
  }

  /**
   * The first sequence whose row was claimed or settled at or after `cutoff`.
   * Sequences grow with insertion and `claimed_at` holds the claim time until
   * settlement writes the settlement time, so rows below the bound are old.
   * A row settled long after its claim only moves the bound down, never up:
   * the search is conservative, and each row is checked again when deleted.
   * About twenty indexed probes; no scan of the payload-heavy table.
   */
  settledRetentionBound(cutoff: number): number {
    this.assertMaintenance("MCP receipts retention");
    const edge = this.db.query<{ lo: number | null; hi: number | null }, []>(
      "SELECT MIN(sequence) AS lo, MAX(sequence) AS hi FROM mcp_receipts").get();
    if (edge?.lo == null || edge.hi == null) return 0;
    const probe = this.db.query<{ sequence: number; claimed_at: number }, [number]>(
      "SELECT sequence, claimed_at FROM mcp_receipts WHERE sequence >= ? ORDER BY sequence LIMIT 1");
    let lo = edge.lo;
    let hi = edge.hi + 1;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      const row = probe.get(mid);
      if (!row || row.sequence >= hi) hi = mid;
      else if (row.claimed_at < cutoff) lo = row.sequence + 1;
      else hi = mid;
    }
    return lo;
  }

  /**
   * Deletes settled durable receipts older than `cutoff` among the next
   * `limit` durable rows after sequence `after` and below `bound`, in one
   * short write transaction. Claimed, dispatching and legacy pending rows stay
   * whatever their age; bounded read receipts keep their own count and byte
   * budgets. `last` is where the next batch continues.
   */
  expireSettledReceipts(cutoff: number, after: number, bound: number, limit = MCP_RECEIPT_RETENTION_BATCH): { scanned: number; deleted: number; last: number } {
    this.assertMaintenance("MCP receipts retention");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const window = this.db.query<{ scanned: number; last: number | null }, [number, number, number]>(`
        SELECT COUNT(*) AS scanned, MAX(sequence) AS last FROM (
          SELECT sequence FROM mcp_receipts
          WHERE retention = 'durable' AND sequence > ? AND sequence < ?
          ORDER BY sequence LIMIT ?
        )
      `).get(after, bound, Math.max(1, Math.floor(limit)))!;
      const deleted = window.last === null ? 0 : this.db.query<unknown, [number, number, number]>(`
        DELETE FROM mcp_receipts
        WHERE sequence > ? AND sequence <= ? AND retention = 'durable'
          AND result_json IS NOT NULL
          AND (stage IS NULL OR stage IN ('settled', 'not-executed'))
          AND claimed_at < ?
      `).run(after, window.last, cutoff).changes;
      this.db.exec("COMMIT");
      return { scanned: window.scanned, deleted, last: window.last ?? after };
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  /** Page accounting for the reclaim decisions below. */
  storageReport(): { pageSize: number; pages: number; freePages: number; incremental: boolean } {
    const pragma = (name: string) => Number(Object.values(this.db.query(`PRAGMA ${name}`).get() as Record<string, number>)[0]);
    return { pageSize: pragma("page_size"), pages: pragma("page_count"), freePages: pragma("freelist_count"), incremental: pragma("auto_vacuum") === 2 };
  }

  /** Returns up to `maxPages` free pages to the filesystem. Works only on a
   * file in incremental auto-vacuum mode; elsewhere freed pages are reused. */
  reclaimFreePages(maxPages: number): number {
    this.assertMaintenance("MCP receipts space reclaim");
    const before = this.storageReport();
    if (!before.incremental || before.freePages === 0) return 0;
    this.db.exec(`PRAGMA incremental_vacuum(${Math.max(1, Math.floor(maxPages))})`);
    return before.freePages - this.storageReport().freePages;
  }

  /**
   * Switches a file created before incremental auto-vacuum to it, once, with a
   * full VACUUM. That VACUUM holds the writer for its whole run and needs a
   * temporary copy plus a WAL of the live content, so it runs only when the
   * content is at most `maxBytes` and the filesystem has three times that free.
   */
  compactOnce(options: { maxBytes?: number; freeBytes?: (directory: string) => number } = {}): "compacted" | "not-needed" | "too-large" | "low-disk" {
    this.assertMaintenance("MCP receipts compaction");
    const report = this.storageReport();
    if (report.incremental) return "not-needed";
    const used = (report.pages - report.freePages) * report.pageSize;
    if (used > (options.maxBytes ?? MCP_RECEIPTS_COMPACTION_MAX_BYTES)) return "too-large";
    const freeBytes = options.freeBytes ?? ((directory: string) => {
      const stats = fs.statfsSync(directory);
      return stats.bavail * stats.bsize;
    });
    if (freeBytes(path.dirname(this.filename)) < used * 3) return "low-disk";
    this.db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    this.db.exec("VACUUM");
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    this.secureFiles();
    return "compacted";
  }

  private assertMaintenance(step: string): void {
    if (!this.prepared) throw new Error(`${step} belongs to the process that prepares the receipts database`);
    assertStateStartupMutation(path.dirname(this.filename), step);
  }

  close(): void {
    this.db.close();
  }

  /**
   * Creates the tables and adds every column a database from an earlier
   * schema lacks, in ONE write transaction under the startup owner's fence.
   * Other processes only validate the schema the Viewer prepared. The write
   * lock serializes inspection and migration by permitted startup owners.
   */
  private initializeSchema(): void {
    assertStateStartupMutation(path.dirname(this.filename), "MCP receipts schema preparation");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS mcp_receipt_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS mcp_receipts (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          receipt_key TEXT NOT NULL UNIQUE,
          digest TEXT NOT NULL,
          retention TEXT NOT NULL CHECK(retention IN ('bounded', 'durable')),
          result_json TEXT,
          storage_bytes INTEGER NOT NULL,
          claimed_at INTEGER NOT NULL
        );
      `);
      /* #1490: the bound identity and dispatch stage of a recoverable mutation.
         Added in place so an existing database keeps every row it holds; rows
         from before carry NULL in both and are read as legacy. */
      const columns = new Set(this.db.query<{ name: string }, []>("PRAGMA table_info(mcp_receipts)").all().map((column) => column.name));
      if (!columns.has("binding_json")) this.db.exec("ALTER TABLE mcp_receipts ADD COLUMN binding_json TEXT");
      if (!columns.has("stage")) this.db.exec("ALTER TABLE mcp_receipts ADD COLUMN stage TEXT");
      if (!columns.has("recovery_result_json")) this.db.exec("ALTER TABLE mcp_receipts ADD COLUMN recovery_result_json TEXT");
      receiptIndexes.install(this.db, path.dirname(this.filename));
      projectStartReceiptIndexes.install(this.db, path.dirname(this.filename));
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  private importLegacyFile(legacyFilePath: string | undefined): void {
    if (!legacyFilePath || this.meta("legacy_import_v2") === "complete") return;
    let state: ReceiptFile;
    try {
      state = readReceiptFile(legacyFilePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (!fs.existsSync(legacyFilePath)) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const insert = this.db.query<unknown, [string, string, ReceiptRetention, string | null, number, number, string | null, string | null, string | null]>(`
        INSERT OR IGNORE INTO mcp_receipts(
          receipt_key, digest, retention, result_json, storage_bytes, claimed_at, binding_json, stage, recovery_result_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      let claimedAt = this.now() - Object.keys(state.readReceipts).length - Object.keys(state.mutationReceipts).length;
      const importCollection = (receipts: Record<string, Receipt>, retention: ReceiptRetention) => {
        for (const [key, receipt] of Object.entries(receipts)) {
          const resultJson = receipt.result === undefined ? null : JSON.stringify(receipt.result);
          const bindingJson = receipt.binding === undefined ? null : JSON.stringify(receipt.binding);
          const recoveryJson = receipt.recoveryResult === undefined ? null : JSON.stringify(receipt.recoveryResult);
          insert.run(
            key, receipt.digest, retention, resultJson,
            this.storageBytes(key, receipt.digest, resultJson, bindingJson, recoveryJson), claimedAt, bindingJson, receipt.stage ?? null, recoveryJson,
          );
          claimedAt += 1;
        }
      };
      importCollection(state.mutationReceipts, "durable");
      importCollection(state.readReceipts, "bounded");
      this.pruneBoundedReceipts(this.now());
      this.db.query<unknown, [string, string]>(`
        INSERT INTO mcp_receipt_meta(key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run("legacy_import_v2", "complete");
      this.db.exec("COMMIT");
      /* The legacy payload can be much larger than the retained read budget.
         Compact once after its one-time import so deleted response pages never
         become the new long-lived database baseline. */
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  private pruneBoundedReceipts(now: number): void {
    /* Bounded reads have a lease longer than the SDK's 30-second call budget.
       A crash cannot strand their claims forever; after the lease, a restart or
       any later receipt transaction removes them before completed replay rows
       are considered for count/byte retention. Durable mutation claims never
       enter this expiry path. */
    this.db.query<unknown, [number]>(`
      DELETE FROM mcp_receipts
      WHERE retention = 'bounded'
        AND result_json IS NULL
        AND claimed_at <= ?
    `).run(now - this.boundedPendingTtlMs);
    this.db.query<unknown, [number]>(`
      DELETE FROM mcp_receipts
      WHERE sequence IN (
        SELECT sequence
        FROM mcp_receipts
        WHERE retention = 'bounded' AND result_json IS NOT NULL
        ORDER BY sequence ASC
        LIMIT MAX(0, (
          SELECT COUNT(*) - ? FROM mcp_receipts WHERE retention = 'bounded'
        ))
      )
    `).run(this.readReceiptCountCap);
    const aggregate = this.db.query<{ storage_bytes: number }, []>(`
      SELECT COALESCE(SUM(storage_bytes), 0) AS storage_bytes
      FROM mcp_receipts
      WHERE retention = 'bounded'
    `).get()?.storage_bytes ?? 0;
    let excessBytes = aggregate - this.readReceiptByteCap;
    if (excessBytes <= 0) return;
    const completed = this.db.query<{ sequence: number; storage_bytes: number }, []>(`
      SELECT sequence, storage_bytes
      FROM mcp_receipts
      WHERE retention = 'bounded' AND result_json IS NOT NULL
      ORDER BY sequence ASC
    `).all();
    const expired: number[] = [];
    for (const receipt of completed) {
      if (excessBytes <= 0) break;
      expired.push(receipt.sequence);
      excessBytes -= receipt.storage_bytes;
    }
    const remove = this.db.query<unknown, [number]>("DELETE FROM mcp_receipts WHERE sequence = ?");
    for (const sequence of expired) remove.run(sequence);
  }

  private parseResult(key: string, serialized: string): McpToolResult {
    let parsed: unknown;
    try {
      parsed = parseSqliteJson(serialized, this.db);
    } catch (error) {
      throw new Error("invalid MCP receipt database result JSON", { cause: error });
    }
    const parts = receiptKeyParts(key);
    if (!parts || !validReceiptResult(parsed, parts.toolName, parts.requestId)) {
      throw new Error("invalid MCP receipt database result");
    }
    return parsed;
  }

  private storageBytes(key: string, digest: string, resultJson: string | null, bindingJson: string | null = null, recoveryJson: string | null = null): number {
    return Buffer.byteLength(key)
      + Buffer.byteLength(digest)
      + (resultJson === null ? 0 : Buffer.byteLength(resultJson))
      + (bindingJson === null ? 0 : Buffer.byteLength(bindingJson))
      + (recoveryJson === null ? 0 : Buffer.byteLength(recoveryJson));
  }

  private meta(key: string): string | null {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM mcp_receipt_meta WHERE key = ?").get(key)?.value ?? null;
  }

  private secureFiles(): void {
    for (const target of [this.filename, `${this.filename}-wal`, `${this.filename}-shm`]) {
      try {
        fs.chmodSync(target, 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
}

/** Retry only receipt transactions, never the tool binding they protect. Each
 * failed attempt has rolled back before yielding, including schema startup. */
export async function openAsyncMcpReceiptStore(
  filename: string,
  options: Omit<SqliteMcpReceiptStoreOptions, "busyTimeoutMs"> = {},
): Promise<ProjectStartReceiptStore & { close(): void }> {
  const attempt = <T>(phase: string, operation: () => T): Promise<T> =>
    withViewerOperation("mcp.receipts", () => waitForStateLock(`mcp.receipts.${phase}`,
      () => stateLockAttempt(`mcp.receipts.${phase}`, operation, "mcp-receipts"),
      { waitMs: 5000, subject: "mcp-receipts" }));
  const store = await attempt("initialize", () => new SqliteMcpReceiptStore(filename, { ...options, busyTimeoutMs: 0 }));
  return {
    claim: (...args) => attempt("claim", () => store.claim(...args)),
    complete: (...args) => attempt("complete", () => store.complete(...args)),
    release: (...args) => attempt("release", () => store.release(...args)),
    lookup: (...args) => attempt("lookup", () => store.lookup(...args)),
    markDispatching: (...args) => attempt("dispatch", () => store.markDispatching(...args)),
    bindCreatedTarget: (...args) => attempt("bind", () => store.bindCreatedTarget(...args)),
    fenceUndispatched: (...args) => attempt("fence", () => store.fenceUndispatched(...args)),
    settle: (...args) => attempt("settle", () => store.settle(...args)),
    updateProjectStart: (...args) => attempt("project-start-checkpoint", () => store.updateProjectStart(...args)),
    pendingProjectStarts: (...args) => attempt("project-start-pending", () => store.pendingProjectStarts(...args)),
    close: () => store.close(),
  };
}

/** Keep the existing key so an unbound legacy claim cannot be replayed or
 * replaced. The digest binds both pending work and its eventual answer. */
function callerBoundDigest(digest: string, identity?: string, target?: string): string {
  return identity === undefined && target === undefined ? digest
    : crypto.createHash("sha256").update(JSON.stringify(["mcp-receipt-v1", digest, identity, target])).digest("hex");
}

function clientRequestId(args: McpToolArgs): string | null {
  return typeof args.clientRequestId === "string" && args.clientRequestId.trim() ? args.clientRequestId.trim() : null;
}

function failure(
  toolName: string,
  requestId: string | null,
  code: string,
  error: string,
  retryable: boolean,
  replayed = false,
  details?: McpToolPayload,
): McpToolFailure {
  return { ok: false, toolName, clientRequestId: requestId, replayed, error, code, retryable, ...(details ? { details } : {}) };
}

function telegramFileRequestIdRefusal(toolName: string, args: McpToolArgs): McpToolFailure | null {
  if ((toolName !== "telegram_bot_send_document" && toolName !== "telegram_bot_send_media")
    || typeof args.clientRequestId !== "string") return null;
  const canonical = clientRequestId(args);
  const hit = documentSecret(args.clientRequestId)
    ?? (canonical && canonical !== args.clientRequestId ? documentSecret(canonical) : null);
  return hit ? failure(toolName, null, "document_secret",
    `The request ID contains a detected secret (${hit.secretClass}) at clientRequestId, line ${hit.line}. Remove it before sending.`,
    false, false, { ...hit, location: "clientRequestId" }) : null;
}

function receiptConflict(toolName: string, requestId: string): McpToolFailure {
  return failure(toolName, requestId, "idempotency_conflict", "clientRequestId does not match the original call", false, true);
}

export interface McpToolService {
  callTool(toolName: string, args: McpToolArgs, context?: McpToolCallContext): Promise<McpToolResult>;
  /** Read an already settled, caller-owned receipt; never claim or dispatch. */
  replayTool?(toolName: string, args: McpToolArgs, context?: McpToolCallContext): Promise<McpToolResult | null>;
}

type McpTimingOutcome = "success" | "failure" | "replay" | "conflict" | "pending" | "deadline" | "cancelled";
type McpTimingPhase = "caller" | "http" | "claim" | "binding" | "completion" | "serialization" | "serviceTotal" | "replay";

interface McpToolTimingSample {
  toolName: McpToolName;
  outcome: McpTimingOutcome;
  phases: Partial<Record<McpTimingPhase, number>>;
  resultSizeBytes?: number;
  deadlineBudgetMs?: number;
  unfinishedAgeMs?: number;
}

export interface McpAggregateMeasure {
  samples: number;
  total: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface McpToolTimingSummary {
  toolName: McpToolName;
  calls: number;
  outcomes: Record<McpTimingOutcome, number>;
  phases: Record<McpTimingPhase, McpAggregateMeasure>;
  resultSizeBytes: McpAggregateMeasure;
  deadline: {
    callsWithDeadline: number;
    exceeded: number;
    budgetMs: McpAggregateMeasure;
  };
  cancellation: { cancelled: number };
  unfinishedAgeMs: McpAggregateMeasure;
}

const TIMING_SAMPLE_CAP = 2_048;

class AggregateMeasure {
  private readonly recent: number[] = [];
  private count = 0;
  private total = 0;
  private maximum = 0;

  add(value: number | undefined): void {
    if (value === undefined || !Number.isFinite(value) || value < 0) return;
    this.count += 1;
    this.total += value;
    this.maximum = Math.max(this.maximum, value);
    if (this.recent.length < TIMING_SAMPLE_CAP) this.recent.push(value);
    else this.recent[(this.count - 1) % TIMING_SAMPLE_CAP] = value;
  }

  snapshot(): McpAggregateMeasure {
    const values = this.recent.toSorted((left, right) => left - right);
    const percentile = (quantile: number) => values.length
      ? values[Math.max(0, Math.ceil(values.length * quantile) - 1)]!
      : 0;
    return {
      samples: this.count,
      total: this.total,
      p50: percentile(0.5),
      p95: percentile(0.95),
      p99: percentile(0.99),
      max: this.maximum,
    };
  }
}

type MutableToolTiming = {
  calls: number;
  outcomes: Record<McpTimingOutcome, number>;
  phases: Record<McpTimingPhase, AggregateMeasure>;
  resultSizeBytes: AggregateMeasure;
  deadlineBudgetMs: AggregateMeasure;
  unfinishedAgeMs: AggregateMeasure;
};

const MCP_TIMING_OUTCOMES: McpTimingOutcome[] = [
  "success", "failure", "replay", "conflict", "pending", "deadline", "cancelled",
];
const MCP_TIMING_PHASES: McpTimingPhase[] = [
  "caller", "http", "claim", "binding", "completion", "serialization", "serviceTotal", "replay",
];

function mutableToolTiming(): MutableToolTiming {
  return {
    calls: 0,
    outcomes: Object.fromEntries(MCP_TIMING_OUTCOMES.map((outcome) => [outcome, 0])) as Record<McpTimingOutcome, number>,
    phases: Object.fromEntries(MCP_TIMING_PHASES.map((phase) => [phase, new AggregateMeasure()])) as Record<McpTimingPhase, AggregateMeasure>,
    resultSizeBytes: new AggregateMeasure(),
    deadlineBudgetMs: new AggregateMeasure(),
    unfinishedAgeMs: new AggregateMeasure(),
  };
}

/** Numeric-only per-tool aggregates. No request or response values enter this module. */
export class McpToolTimingAggregate {
  private readonly tools = new Map<McpToolName, MutableToolTiming>(
    MCP_TOOL_NAMES.map((toolName) => [toolName, mutableToolTiming()]),
  );

  observe(sample: McpToolTimingSample): void {
    const timing = this.tools.get(sample.toolName)!;
    timing.calls += 1;
    timing.outcomes[sample.outcome] += 1;
    for (const phase of MCP_TIMING_PHASES) timing.phases[phase].add(sample.phases[phase]);
    timing.resultSizeBytes.add(sample.resultSizeBytes);
    timing.deadlineBudgetMs.add(sample.deadlineBudgetMs);
    timing.unfinishedAgeMs.add(sample.unfinishedAgeMs);
  }

  snapshot(): McpToolTimingSummary[] {
    return MCP_TOOL_NAMES.map((toolName) => {
      const timing = this.tools.get(toolName)!;
      return {
        toolName,
        calls: timing.calls,
        outcomes: { ...timing.outcomes },
        phases: Object.fromEntries(MCP_TIMING_PHASES.map((phase) => [phase, timing.phases[phase].snapshot()])) as Record<McpTimingPhase, McpAggregateMeasure>,
        resultSizeBytes: timing.resultSizeBytes.snapshot(),
        deadline: {
          callsWithDeadline: timing.deadlineBudgetMs.snapshot().samples,
          exceeded: timing.outcomes.deadline,
          budgetMs: timing.deadlineBudgetMs.snapshot(),
        },
        cancellation: { cancelled: timing.outcomes.cancelled },
        unfinishedAgeMs: timing.unfinishedAgeMs.snapshot(),
      };
    });
  }
}

const productionMcpToolTimings = new McpToolTimingAggregate();

export function mcpToolTimingSnapshot(): McpToolTimingSummary[] {
  return productionMcpToolTimings.snapshot();
}

export interface McpToolServiceOptions {
  timings?: McpToolTimingAggregate;
  /** #1490: the tools whose claim is bound to the caller before dispatch and
      recoverable under the original clientRequestId afterwards. Requires a
      store that {@link supportsMcpRecovery}. */
  recovery?: Partial<Record<McpToolName, McpRecoverableTool>>;
}

/** The closed outcome vocabulary of original-key recovery (#1490). */
export type McpRecoveryOutcome = "accepted" | "in-flight" | "settled" | "not-executed" | "history-expired" | "unknown";

/** What a caller may do next, stated on the answer rather than implied by
    `retryable`. `original-key-lookup` is the ONLY permitted action on an
    unknown or open outcome: never a new key, never an automatic resend. */
export type McpRecoveryNextAction = "original-key-lookup" | "follow-disposition" | "new-request-permitted" | "correct-request" | "manual-check";

export interface McpRecoveryEvidence {
  /** A downstream admission CAS fenced this exact attempt before any effect. */
  seatMessageFenced?: true;
  outcome: McpRecoveryOutcome;
  /** Provenance of this answer: which durable record or journal supplied it,
      or `none` when nothing was found. */
  evidence: string;
  reason: string | null;
  /** Every actual identifier the evidence carries (operationId, launchId,
      conversationId, transcriptPath, deliveryId). Empty when nothing was found. */
  ids: Record<string, string>;
  /** Terminal facts for a settled outcome: the actual state, resend guidance,
      duplicate risk, or the recorded error. */
  facts?: McpToolPayload;
  /** For a legacy record (claimed before bindings existed): whether existing
      durable evidence establishes that the CURRENT caller owns it. Anything
      but `established` discloses nothing. */
  ownership?: "established" | "unknown";
}

export interface McpRecoverableTool {
  /** Resolve the server-derived caller and target for fresh admission. Runs
      before receipt access unless bindForRecovery authenticates that access first. */
  bind(args: McpToolArgs): McpRequestBindingInput | Promise<McpRequestBindingInput>;
  /** Fresh-request admission after an absent receipt lookup, before any claim.
      Existing receipts retain their recorded caller and digest checks. */
  authorizeClaim?(args: McpToolArgs, binding: McpRequestBindingInput): void | Promise<void>;
  /** Authenticate recovery without resolving a mutable target name. Existing
      receipts supply their own target; absent receipts still run bind before admission. */
  bindForRecovery?(args: McpToolArgs): McpRequestBindingInput | Promise<McpRequestBindingInput>;
  /** Synchronous native session fence before claim, dispatch or disclosure. */
  currentCaller?(): McpRequestCaller;
  canonicalSpawnProject?(project: string): string;
  mayRecoverSpawn?(recorded: McpRequestBinding, caller: McpRequestCaller): boolean;
  /** Read downstream evidence, optionally fencing an unadmitted attempt.
      Must never dispatch, enqueue, retry, withdraw or spawn. */
  recover(binding: McpRequestBinding, options: { legacy: boolean; context?: McpToolCallContext; args?: McpToolArgs; fenceAdmission?: boolean; inheritedSpawn?: boolean; spawnClaim?: "held" | "abandoned" }): Promise<McpRecoveryEvidence>;
}

/**
 * Thrown by a binding whose one dispatch may have reached the server without
 * an answer coming back: a timeout after the request was written, a reset, an
 * unreadable body, a proxy status that says nothing about the upstream. The
 * service reports it as `unknown` and never redispatches.
 */
export class McpDispatchUncertainError extends Error {
  constructor(message: string, readonly details: McpToolPayload = {}) {
    super(message);
    this.name = "McpDispatchUncertainError";
  }
}

/**
 * Thrown by the transport when it can PROVE the request never left this
 * process: the kernel refused the connection, so no byte was written and the
 * server did nothing. The one transport failure that closes an attempt as
 * not-executed.
 */
export class McpDispatchNotExecutedError extends Error {
  /** What the server said when it refused before doing anything, kept on
      the settled answer. */
  readonly details: McpToolPayload;

  constructor(message: string, details: McpToolPayload = {}) {
    super(message);
    this.name = "McpDispatchNotExecutedError";
    this.details = details;
  }
}

/**
 * The server's own answer to the one dispatch: a JSON verdict with a status.
 * Carries every id the verdict named. Distinct from a refusal a binding raises
 * on its own, so the service knows this one came back from the server.
 */
export class McpDispatchVerdictError extends McpToolRefusal {
  constructor(message: string, details: McpToolPayload & { status: number }) {
    super(message, details);
    this.name = "McpDispatchVerdictError";
  }
}

/** A final dispatch was affirmatively refused after an earlier effect was
    confirmed. The binding preserves that effect separately; the composite
    request closes with a refusal and cannot authorize another creation. */
export class McpDispatchSettledRefusalError extends McpToolRefusal {
  constructor(message: string, details: McpToolPayload) {
    super(message, {
      ...details,
      outcome: "settled",
      evidence: "dispatch-refused",
      nextAction: "follow-disposition",
    });
    this.name = "McpDispatchSettledRefusalError";
  }
}

function sameCaller(recorded: McpRequestCaller, current: McpRequestCaller): boolean {
  return recorded.kind === current.kind
    && recorded.project === current.project
    && recorded.conversationId === current.conversationId;
}

function identifiedCaller(caller: McpRequestCaller): boolean {
  return caller.kind === "root" || (caller.kind === "worker" && caller.conversationId !== null);
}

/** The string-valued ids a refusal carried, kept on an uncertain answer. */
function stringIds(details: McpToolPayload): Record<string, string> {
  const ids: Record<string, string> = {};
  for (const name of ["operationId", "launchId", "conversationId", "deliveryId", "transcriptPath"]) {
    const value = details[name];
    if (typeof value === "string" && value) ids[name] = value;
  }
  return ids;
}

function nextActionFor(outcome: McpRecoveryOutcome): McpRecoveryNextAction {
  if (outcome === "history-expired") return "manual-check";
  if (outcome === "settled") return "follow-disposition";
  if (outcome === "not-executed") return "new-request-permitted";
  return "original-key-lookup";
}

const RECOVERY_NOT_PERMITTED = "this clientRequestId cannot be recovered by this caller";
const CALLER_UNIDENTIFIED = "the caller's identity could not be established, so this mutation is refused before anything is claimed or dispatched";

function recoveryAnswer(
  toolName: McpToolName,
  requestId: string,
  evidence: McpRecoveryEvidence,
  replayed: boolean,
  original?: McpToolResult | null,
): McpToolResult {
  const shared: McpToolPayload = {
    recovered: true,
    outcome: evidence.outcome,
    evidence: evidence.evidence,
    reason: evidence.reason,
    nextAction: nextActionFor(evidence.outcome),
    ...evidence.ids,
    ...(evidence.facts ?? {}),
    ...(original ? { original } : {}),
  };
  if (evidence.outcome === "unknown") {
    return failure(
      toolName,
      requestId,
      "outcome_unknown",
      evidence.reason ?? "the outcome of this request is unknown; look it up again under the same clientRequestId",
      false,
      replayed,
      shared,
    );
  }
  if (evidence.outcome === "history-expired") {
    return failure(toolName, requestId, "history_expired", evidence.reason ?? "Check delivery manually before sending again.", false, replayed, shared);
  }
  if (evidence.outcome === "not-executed") {
    return failure(
      toolName,
      requestId,
      "not_executed",
      evidence.reason ?? "this request was never dispatched and the attempt is permanently closed",
      true,
      replayed,
      shared,
    );
  }
  return { ...shared, ok: true, toolName, clientRequestId: requestId, replayed };
}

/** Omit task-private review history and recheck challenges in retained replies. */
function publicAnswerFields<T>(value: T, currentChallenge?: McpToolBinding["currentPublicationChallenge"], sha?: string): T {
  const seen = new WeakMap<object, unknown>();
  const visit = (item: unknown): unknown => {
    if (!item || typeof item !== "object") return item;
    if (seen.has(item)) return seen.get(item);
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) return item;
    if (Array.isArray(item)) {
      const copy: unknown[] = []; seen.set(item, copy);
      for (const child of item) copy.push(visit(child));
      return copy;
    }
    const record = item as Record<string, unknown>;
    const task = typeof record.id === "string" && typeof record.project === "string" && typeof record.status === "string";
    const copy: Record<string, unknown> = {}; seen.set(item, copy);
    for (const [key, child] of Object.entries(record)) {
      if (task && ["prototypeReviews", "prototypeReviewReplica", "prototypeReview", "prototypeReviewEvictions", "prototypeReviewHistoryTruncated"].includes(key)) continue;
      if (key === "publicationRetryChallenge" && currentChallenge) {
        const id = record.pipelineId ?? record.id;
        if (typeof id !== "string" || typeof child !== "string" || child !== currentChallenge(id, sha)) continue;
      }
      Object.defineProperty(copy, key, { value: visit(child), enumerable: true, writable: true, configurable: true });
    }
    return copy;
  };
  return visit(value) as T;
}

export function createMcpToolService(
  bindings: McpToolBindings,
  receipts: McpReceiptStore,
  /** #691 §6: the per-identity fence. Absent means "no fence", which is what every
      existing caller of this factory means and gets. */
  policy?: McpToolPolicy,
  options: McpToolServiceOptions = {},
): McpToolService {
  const inFlight = new Map<string, { digest: string; result: Promise<McpToolResult> }>();
  // A failed local dispatch marker proves this invocation never called the
  // binding. Retain that proof if its owner-bound claim release is temporarily
  // unavailable, so a same-process retry can finish cleanup before claiming.
  const pendingLocalReleases = new Map<string, { digest: string; binding: McpRequestBinding; store: McpRecoveryReceiptStore }>();
  bindings = witnessStoreWriters(bindings);
  const service: McpToolService = {
    async replayTool(toolName, args, context) {
      if (!(MCP_TOOL_NAMES as readonly string[]).includes(toolName) || !supportsMcpRecovery(receipts)) return null;
      const tool = toolName as McpToolName;
      const scopeOf = bindings[tool].replayReceiptScope;
      if (!scopeOf) return null;
      const identityOf = bindings[tool].receiptIdentity;
      const identity = identityOf?.();
      const effective = (await normalizeShortIdArgs(normalizeBoundedMcpNumerics(tool, args).args));
      const requestId = clientRequestId(effective);
      const scope = scopeOf(effective);
      if (!requestId || !scope) return null;
      const permit = () => policy?.permit(tool, effective);
      const verdict = permit();
      if (verdict && !verdict.allowed) return failure(tool, requestId, verdict.code, verdict.error, verdict.retryable === true);
      let record: McpReceiptRecord | null;
      try { record = await receipts.lookup(receiptKey(tool, requestId, scope)); }
      catch { return failure(tool, requestId, "receipt_unavailable", "the caller's receipt could not be read", true, false, { check: "receipt-store" }); }
      // Storage may yield across a caller switch or a seat replacement. A
      // receipt read cannot acquire the departed caller's authority.
      const stillOwnsReceipt = () => runWithMcpCallerResolution(() => identityOf?.() === identity && scopeOf(effective) === scope);
      const scopeRefusal = { code: "workspace_forbidden", check: "prototype-receipt-scope", retryable: false };
      const scopeError = "workspace access denied (prototype-receipt-scope)";
      if (!stillOwnsReceipt()) return failure(tool, requestId, scopeRefusal.code, scopeError, false, false, scopeRefusal);
      const current = permit();
      if (current && !current.allowed) return failure(tool, requestId, current.code, current.error, false);
      if (!record?.result) return null;
      const digest = callerBoundDigest(requestDigest(tool, bindings[tool].canonicalizeReceiptArgs?.(effective) ?? effective), identity);
      if (record.digest !== digest) return receiptConflict(tool, requestId);
      // A retryable publication still needs the Viewer's claim recovery path.
      if (!record.result.ok && record.result.retryable) return null;
      if (context) retainResponseAuthority(context, () => {
        if (!stillOwnsReceipt()) {
          throw new McpToolRefusal(scopeError, scopeRefusal);
        }
      });
      let result = publicAnswerFields({ ...record.result, replayed: true }, bindings[tool].currentPublicationChallenge,
        typeof effective.publicationRetrySha === "string" ? effective.publicationRetrySha : undefined);
      if (effective.full !== true && tool !== "relay_clones") result = shortIdsInAnswer(result);
      return result;
    },
    callTool: async function callTool(toolName: string, args: McpToolArgs, context: McpToolCallContext = {}): Promise<McpToolResult> {
      if (!(MCP_TOOL_NAMES as readonly string[]).includes(toolName)) {
        if ((RETIRED_FLOW_TOOL_NAMES as readonly string[]).includes(toolName)) {
          return failure(toolName, clientRequestId(args), FLOW_RETIREMENT.code, RETIRED_FLOW_TOOL_ANSWER, false, false,
            { replacement: [...RETIRED_FLOW_TOOL_REPLACEMENT] });
        }
        return failure(toolName, clientRequestId(args), "unknown_tool", `Unknown viewer tool: ${toolName}`, false);
      }
      const typedTool = toolName as McpToolName;
      const fileSend = typedTool === "telegram_bot_send_document" || typedTool === "telegram_bot_send_media";
      if (args && typeof args === "object" && "nativeCallerProof" in args) {
        const { nativeCallerProof, ...logicalArgs } = args;
        if (nativeCallerProof !== undefined && (typeof nativeCallerProof !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(nativeCallerProof))) {
          return failure(toolName, clientRequestId(args), "invalid_request", "nativeCallerProof must be a hook-generated proof; do not invent or copy it", false);
        }
        return runWithNativeCallProof(typeof nativeCallerProof === "string" ? nativeCallerProof : undefined, toolName, logicalArgs,
          () => callTool(toolName, logicalArgs, context));
      }
      const binding = bindings[typedTool];
      const recoverable = options.recovery?.[typedTool] ?? null;
      const pageCaller = mcpPageCursorCaller();
      const normalized = normalizeBoundedMcpNumerics(typedTool, args);
      let effectiveArgs = normalized.args;
      // These keyed reads depend on current authority, even when the request key repeats.
      const keyedLiveRead = (typedTool === "recorded_check" && effectiveArgs.action === "read")
        || (typedTool === "voice_tools" && (effectiveArgs.action === "status" || effectiveArgs.action === "list"));
      const liveHistory = Boolean(context.workspaceTranscript)
        && (typedTool === "get_conversation" || typedTool === "conversation_messages" || typedTool === "search_transcripts");
      const dismissalTarget = typedTool === "dismiss_attention" && isRecord(effectiveArgs.target) ? effectiveArgs.target : null;
      const bypassReceipt = liveHistory || RECEIPT_FREE_READ_TOOLS.has(typedTool) || (typedTool === "curate_rules" && effectiveArgs.action === "read")
        || (typedTool === "get_orchestrator" && effectiveArgs.seatTextPath !== undefined)
        || (dismissalTarget?.kind === "unconfirmed-delivery" && dismissalTarget.operationId === undefined)
        || (typedTool === "relay_clones" && (effectiveArgs.action === "list" || effectiveArgs.action === "status"
          || effectiveArgs.action === "avatar" && typeof effectiveArgs.jobId === "string"))
        || keyedLiveRead
        || (typedTool === "backfill_worktree_projects" && effectiveArgs.dryRun !== false)
        || (["codex_cloud_environment", "claude_cloud_task"].includes(typedTool) && effectiveArgs.action === "read" && effectiveArgs.clientRequestId === undefined)
        || (effectiveArgs.clientRequestId === undefined && OPTIONAL_READ_KEY_TOOLS.has(typedTool));
      if (typedTool === "search_memory" && typeof effectiveArgs.clientRequestId === "string"
        && effectiveArgs.clientRequestId.trim().length > 256) {
        return failure(typedTool, null, "invalid_request", "clientRequestId must be at most 256 characters for search_memory", false);
      }
      const callStartedAt = performance.now();
      const phaseDurations: Partial<Record<McpTimingPhase, number>> = {};
      context = { ...context, recordTiming: (phase, milliseconds) => {
        phaseDurations[phase] = (phaseDurations[phase] ?? 0) + milliseconds;
      } };
      const permit = () => {
        const startedAt = performance.now();
        try { return policy?.permit(typedTool, effectiveArgs); }
        finally { phaseDurations.caller = (phaseDurations.caller ?? 0) + performance.now() - startedAt; }
      };
      const measure = async <T>(phase: McpTimingPhase, run: () => T | Promise<T>): Promise<T> => {
        const startedAt = performance.now();
        try { return await run(); }
        finally { phaseDurations[phase] = (phaseDurations[phase] ?? 0) + performance.now() - startedAt; }
      };
      try {
      const deadlineBudgetMs = context.deadlineAt === undefined
        ? undefined
        : Math.max(0, context.deadlineAt - Date.now());
      const finish = (result: McpToolResult, outcome: McpTimingOutcome, unfinishedAgeMs?: number): McpToolResult => {
        if (typedTool === "read_prototype_review" || typedTool === "resend_prototype_review_telegram") {
          result = safePrototypeTelegramReceipts(result) as McpToolResult;
        }
        // Retained answers may predate the linked seat's destination fields.
        if (result.ok && (typedTool === "send_message_to_orchestrator" || typedTool === "message_receipt")
          && typeof result.operationId === "string" && result.operationId.startsWith("seatmsg_")) {
          result = { ...result, ...LINKED_SEAT_RECEIPT_SCOPE };
        }
        if (BOARD_READ_TOOLS.has(typedTool)) result = responseAuthorityResult(typedTool, args, context.responseAuthority, result);
        if (result.ok && result.replayed && context.refreshPrototypeFormReceipt) result = context.refreshPrototypeFormReceipt(result);
        // A hints receipt carries locations. Only the original request can
        // supply the draft bytes to render those locations, including on replay.
        if (typedTool === "issue_report" && effectiveArgs.action === "hints" && result.ok && Array.isArray(result.hintLocations)
          && typeof effectiveArgs.title === "string" && typeof effectiveArgs.body === "string") {
          const { hintLocations, ...receipt } = result;
          const report = { title: effectiveArgs.title.trim(), body: effectiveArgs.body.trim() };
          result = { ...receipt, hints: restoreReportHints(report, hintLocations as StoredReportHint[]) };
        }
        const images = relayImages(result);
        const imageGuard = relayImageGuard(result);
        const imageNote = relayImageNote(result);
        if (!result.replayed) result = bindMcpPageCursorResult(typedTool, result, pageCaller);
        result = publicAnswerFields(result, binding.currentPublicationChallenge,
          typeof effectiveArgs.publicationRetrySha === "string" ? effectiveArgs.publicationRetrySha : undefined);
        if (!isOriginalKeyLookupResult(result)) {
          context.assertResult?.(result);
        }
        const rawRelayResults = result.ok && typedTool === "relay_service_tools" && Array.isArray(result.results) ? result.results : undefined;
        // Receipt identities and acknowledgement digests are protocol values.
        // The consumer must receive the exact bytes the custody ledger stores.
        // Media SHA-256 is content verification data used by the caller.
        const exactHistoryMedia = typedTool === "relay_service_tools" || typedTool === "relay_owner_history" && (effectiveArgs.action === "media" || effectiveArgs.action === "owner_tools");
        const exactForm = typedTool === "read_prototype_review" && effectiveArgs.reviewId !== undefined;
        if (effectiveArgs.full !== true && typedTool !== "start_project" && !exactForm && dismissalTarget?.kind !== "unconfirmed-delivery" && typedTool !== "recorded_check" && typedTool !== "relay_trusted_requesters" && typedTool !== "relay_clones" && !exactHistoryMedia && !(typedTool === "curate_rules" && effectiveArgs.action === "apply")) result = shortIdsInAnswer(result);
        if (rawRelayResults && result && typeof result === "object") {
          Object.defineProperty(result, MCP_PAGE_CURSOR_RAW_RELAY_RESULTS, { value: rawRelayResults });
        }
        withRelayImages(result, images, imageGuard, imageNote);
        const serializationStartedAt = performance.now();
        let resultSizeBytes: number | undefined;
        try {
          resultSizeBytes = Buffer.byteLength(JSON.stringify(result));
        } catch { /* timing must never change a tool outcome */ }
        phaseDurations.serialization = performance.now() - serializationStartedAt;
        phaseDurations.serviceTotal = serializationStartedAt - callStartedAt;
        options.timings?.observe({
          toolName: typedTool,
          outcome,
          phases: phaseDurations,
          resultSizeBytes,
          deadlineBudgetMs,
          unfinishedAgeMs,
        });
        return result;
      };
      // Activity resolves project scope after recovering verified host identities;
      // the generic directory can still be missing a newly launched project.
      let receiptIdentity: string | undefined;
      try {
        if (!bypassReceipt && !recoverable && clientRequestId(effectiveArgs)) receiptIdentity = binding.receiptIdentity?.();
        if (typedTool !== "agent_activity") effectiveArgs = await measure("caller", () => normalizeShortIdArgs(effectiveArgs, context));
      }
      catch (error) {
        const rawDetails = error !== null && typeof error === "object" && "details" in error ? error.details : undefined;
        const details = isRecord(rawDetails) ? rawDetails : {};
        return finish(failure(typedTool, clientRequestId(args), String(details.code ?? "tool_failed"),
          error instanceof Error ? error.message : String(error), details.code === undefined, false, details),
          context.signal?.aborted ? "cancelled" : "failure");
      }
      try { context.boardRead?.assert(); } catch (error) { return boardReadFailure(typedTool, args, error); }
      const retention: ReceiptRetention = MUTATING_MCP_TOOL_NAMES.has(typedTool) ? "durable" : "bounded";
      const requestId = clientRequestId(effectiveArgs);
      // Omitted keys on pure reads mean a fresh observation, without a receipt.
      // Private reads bypass receipts with explicit keys too; other keyed reads replay below.
      if (bypassReceipt) {
        const responseRequestId = keyedLiveRead || liveHistory ? requestId : null;
        if (keyedLiveRead && !requestId) return finish(failure(typedTool, null, "invalid_request", "clientRequestId is required", false), "failure");
        const verdict = permit();
        if (verdict && !verdict.allowed) return finish(failure(typedTool, responseRequestId, verdict.code, verdict.error, verdict.retryable === true), "failure");
        try {
          await measure("caller", async () => bindings[typedTool].authorizeReceipt?.(effectiveArgs));
          context.boardRead?.assert();
          if (context.signal?.aborted) throw context.signal.reason;
          const payload = await measure("binding", () => bindings[typedTool](effectiveArgs, context));
          if (context.signal?.aborted) throw context.signal.reason;
          return finish({ ...payload, ...(normalized.clamped ? { clamped: normalized.clamped } : {}),
            ok: true, toolName: typedTool, clientRequestId: responseRequestId, replayed: false }, "success");
        } catch (error) {
          if (BOARD_READ_TOOLS.has(typedTool)) return finish(boardReadFailure(typedTool, args, error), "failure");
          const reason = context.signal?.aborted ? context.signal.reason : error;
          const outcome = reason instanceof DeadlineExceededError ? "deadline" : context.signal?.aborted ? "cancelled" : "failure";
          return finish(failure(typedTool, responseRequestId,
            error instanceof McpToolRefusal && typeof error.details.code === "string" ? error.details.code : "tool_failed",
            reason instanceof Error ? reason.message : String(reason), error instanceof McpToolRefusal && typeof error.details.retryable === "boolean" ? error.details.retryable : true, false,
            error instanceof McpToolRefusal ? error.details : undefined), outcome);
        }
      }
      if (!requestId) return finish(failure(toolName, null, "invalid_request", "clientRequestId is required", false), "failure");
      const recoveryStore = recoverable && supportsMcpRecovery(receipts) ? receipts : null;
      if (recoverable && !recoveryStore) throw new Error(`MCP receipt store cannot recover ${typedTool}`);

      /* A replaced seat may have lost the answer to its own rotation, and the
         seat record names that rotation only until the next one (#5490). The
         answer this caller was given under this key, for these arguments, is
         read back; nothing is claimed or dispatched, and any other receipt
         answers with the refusal alone. */
      const finishedRotationReceipt = async (): Promise<McpToolResult | null> => {
        const lookup = (receipts as Partial<McpRecoveryReceiptStore>).lookup;
        if (!lookup || receiptIdentity === undefined) return null;
        try {
          const digest = callerBoundDigest(requestDigest(typedTool, binding.canonicalizeReceiptArgs?.(effectiveArgs) ?? effectiveArgs), receiptIdentity);
          const record = await lookup.call(receipts, receiptKey(typedTool, requestId, null));
          return record?.digest === digest && record.result?.ok && !rotationOutcomeOpen(effectiveArgs, record.result)
            && runWithMcpCallerResolution(() => binding.receiptIdentity?.()) === receiptIdentity ? { ...record.result, replayed: true } : null;
        } catch { return null; }
      };

      /* Refused before the receipt is claimed, on purpose. A refusal is a
         property of who is calling, not of the operation, so it must not burn the
         clientRequestId — the same call becomes legitimate the moment the operator
         grants the tool, and a spent receipt would answer it with a stale no. */
      const verdict = permit();
      if (verdict && !verdict.allowed) {
        const recorded = verdict.code === "orchestrator_seat_revoked" && typedTool === "rotate_orchestrator" ? await finishedRotationReceipt() : null;
        return recorded ? finish(recorded, "replay")
          : finish(failure(typedTool, requestId, verdict.code, verdict.error, verdict.retryable === true), "failure");
      }
      if (typedTool === "start_project") {
        const parsed = startProjectInput.safeParse(effectiveArgs);
        if (!parsed.success) return finish(failure(typedTool, requestId, "invalid_request", "start_project arguments are invalid", false), "failure");
        if (!supportsProjectStart(receipts)) {
          return finish(failure(typedTool, requestId, "receipts_not_ready", "project start receipts are unavailable", true), "failure");
        }
        try {
          const payload = await bindings.start_project(parsed.data, { ...context, projectStartReceipts: receipts });
          return finish({ ...payload, ok: true, toolName: typedTool, clientRequestId: requestId, replayed: payload.replayed === true }, "success");
        } catch (error) {
          const refusal = error instanceof McpToolRefusal ? error.details : {};
          return finish(failure(typedTool, requestId,
            typeof refusal.code === "string" ? refusal.code : "outcome_unknown",
            error instanceof McpToolRefusal ? error.message : "project start could not be resolved",
            refusal.retryable === true, false, refusal), "failure");
        }
      }
      let receiptTarget: McpReceiptAccess | undefined;
      // Identity is pinned to this invocation and rechecked at claim admission.
      // This retained guard checks live caller/target authority across awaits
      // without resolving the invocation's identity in a new scope each time.
      const assertReceiptAccess = () => {
        context.assertCaller?.();
        receiptTarget?.assert();
      };
      const assertReceiptIdentity = () => {
        if (binding.receiptIdentity?.() !== receiptIdentity) {
          throw new McpToolRefusal("receipt caller authority changed", { code: "caller_unidentified", retryable: false });
        }
      };
      try {
        if (!recoverable) {
          receiptTarget = binding.captureReceiptTarget?.(effectiveArgs);
          if (receiptTarget) context = { ...context, receiptProject: receiptTarget.project };
          if (receiptIdentity !== undefined || receiptTarget) {
            retainResponseAuthority(context, assertReceiptAccess);
          }
        }
        const authorize = bindings[typedTool].authorizeReceipt;
        if (authorize) {
          const assertReceipt = await authorize(effectiveArgs, context);
          if (assertReceipt) {
            retainResponseAuthority(context, assertReceipt);
            assertReceipt();
            context = { ...context, assertCaller: assertReceipt };
          }
        }
      } catch (error) {
        return finish(failure(typedTool, requestId,
          error instanceof McpToolRefusal && typeof error.details.code === "string" ? error.details.code : "tool_failed",
          error instanceof Error ? error.message : String(error),
          error instanceof McpToolRefusal && error.details.retryable === true, false,
          error instanceof McpToolRefusal ? error.details : undefined), "failure");
      }
      let curatorApply: Awaited<ReturnType<NonNullable<McpToolBinding["curatorApplyRecovery"]>>> | undefined;
      let scope: string | null;
      try {
        context.boardRead?.assert();
        if (typedTool === "curate_rules" && effectiveArgs.action === "apply") {
          curatorApply = await bindings[typedTool].curatorApplyRecovery?.(effectiveArgs);
          curatorApply?.assertCurrent();
          if (context.curatorResponse && curatorApply) context.curatorResponse.assertCurrent = curatorApply.assertCurrent;
          const assertCaller = context.assertCaller;
          if (curatorApply) context = { ...context, assertCaller: () => { assertCaller?.(); curatorApply!.assertCurrent(); } };
        }
        scope = await measure("caller", async () => context.boardRead?.scope ?? await bindings[typedTool].receiptScope?.(effectiveArgs, context) ?? null);
        curatorApply?.assertCurrent();
        context.boardRead?.assert();
      } catch (error) {
        if (BOARD_READ_TOOLS.has(typedTool)) return finish(boardReadFailure(typedTool, args, error), "failure");
        // Nothing is claimed yet, so the same key may be tried again as it is.
        if (error instanceof McpToolRefusal && error.details.code === "workspace_forbidden") {
          return finish(failure(typedTool, requestId, "workspace_forbidden", error.message, false, false, error.details), "failure");
        }
        if (error instanceof McpToolRefusal && error.details.code === "prototype_project_unavailable") {
          return finish(failure(typedTool, requestId, "prototype_project_unavailable", error.message, true, false, error.details), "failure");
        }
        if (error instanceof McpToolRefusal && error.details.code === "short_id_ambiguous") {
          return finish(failure(typedTool, requestId, "short_id_ambiguous", error.message, false, false, error.details), "failure");
        }
        return finish(failure(typedTool, requestId, "tool_failed", error instanceof Error ? error.message : String(error), true), "failure");
      }

      /* #1490: `recoveryOnly` decides only whether an absent claim may start
         work, so it is excluded from the digest — the same logical call with
         and without it is one call. */
      const recoveryOnly = recoverable !== null && effectiveArgs.recoveryOnly === true;
      const digestArgs: McpToolArgs = recoverable
        ? Object.fromEntries(Object.entries(effectiveArgs).filter(([name]) => name !== "recoveryOnly"))
        : effectiveArgs;
      const canonicalArgs = bindings[typedTool].canonicalizeReceiptArgs?.(digestArgs) ?? digestArgs;
      const argumentDigest = requestDigest(typedTool, canonicalArgs);
      const digest = callerBoundDigest(argumentDigest, receiptIdentity, receiptTarget?.fingerprint);
      const key = receiptKey(typedTool, requestId, scope);
      const checkReceiptAccess = !recoverable && (receiptIdentity !== undefined || receiptTarget) ? assertReceiptAccess : undefined;
      const disclose = (answer: McpToolResult): McpToolResult => {
        if (isOriginalKeyLookupResult(answer)) return answer;
        return responseAuthorityResult(typedTool, effectiveArgs, checkReceiptAccess ? { checks: [checkReceiptAccess] } : undefined, answer);
      };
      const finishReceipt = trackMcpClaim(key, digest);
      try {
      /* A recoverable mutation never joins an in-process duplicate: who is
         calling is decided first, and every later call under the key — in
         this process or another — is answered from the durable record. */
      const active = recoverable || curatorApply ? undefined : inFlight.get(key);
      if (active) {
        if (active.digest !== digest) {
          return finish(receiptConflict(toolName, requestId), "conflict");
        }
        const replayStartedAt = performance.now();
        const replayed = { ...await active.result, replayed: true };
        phaseDurations.replay = performance.now() - replayStartedAt;
        return finish(disclose(replayed), "replay");
      }
      let outcome: McpTimingOutcome = "failure";
      let revalidateNative: () => McpToolResult | null = () => null;
      let unfinishedAgeMs: number | undefined;
      const recoverableCall = async (tool: McpRecoverableTool, store: McpRecoveryReceiptStore): Promise<McpToolResult> => {
        /* Authority first, before the store is read: who is calling decides
           what may be disclosed, so it cannot be learned from the answer. A
           refusal here burns nothing — no claim exists yet. */
        let bound: McpRequestBindingInput;
        const callerStartedAt = performance.now();
        try {
          bound = await (tool.bindForRecovery ?? tool.bind)(digestArgs);
        } catch (error) {
          outcome = "failure";
          return failure(
            typedTool,
            requestId,
            error instanceof McpToolRefusal && typeof error.details.code === "string" ? error.details.code : "tool_failed",
            error instanceof Error ? error.message : String(error),
            error instanceof McpUnadmittedRefusal && error.details.retryable === true,
            false,
            error instanceof McpToolRefusal ? error.details : undefined,
          );
        } finally {
          phaseDurations.caller = (phaseDurations.caller ?? 0) + performance.now() - callerStartedAt;
        }
        let binding: McpRequestBinding = {
          version: 1,
          toolName: typedTool,
          clientRequestId: requestId,
          ...bound,
          owner: { pid: process.pid, startIdentity: procBackend.processIdentity(process.pid) },
          claimedAt: new Date().toISOString(),
        };
        /* No identity, no claim: a mutation nobody could ever recover is not
           dispatched, and the refusal is the same whether or not the key
           exists, so it discloses nothing. */
        if (!identifiedCaller(binding.caller)) {
          outcome = "failure";
          return failure(typedTool, requestId, "caller_unidentified", `${CALLER_UNIDENTIFIED}. ${nativeAdmissionMessage(binding.caller.admission)}`, binding.caller.admission?.retryable ?? false, false);
        }
        const invocationProof = binding.caller.nativeProof;
        let inherited: McpRequestBinding | undefined;
        const sameOwner = (recorded: McpRequestCaller, current: McpRequestCaller) =>
          sameCaller(recorded, current) || !!(tool.canonicalSpawnProject && recorded.project
            && recorded.kind === current.kind && recorded.conversationId === current.conversationId
            && tool.canonicalSpawnProject(recorded.project) === current.project);
        const authorizedSuccessor = (previous: McpRequestBinding, caller: McpRequestCaller) =>
          previous.caller.kind === caller.kind && previous.caller.project !== null && (previous.caller.project === caller.project
            || tool.canonicalSpawnProject?.(previous.caller.project) === caller.project)
          && !!previous.caller.conversationId && (tool.mayRecoverSpawn?.(previous, caller)
            ?? caller.predecessors?.includes(previous.caller.conversationId) === true);
        const sessionRefusal = (): McpToolResult | null => {
          if (!invocationProof && !inherited && !binding.caller.seatEpoch) return null;
          let current: McpRequestCaller | undefined;
          try { current = tool.currentCaller?.(); } catch { /* Unavailable evidence grants no identity. */ }
          if (current && identifiedCaller(current) && sameCaller(current, binding.caller)
            && current.nativeProof === invocationProof && current.seatEpoch === binding.caller.seatEpoch
            && (!inherited || authorizedSuccessor(inherited, current))) return null;
          return failure(typedTool, requestId, "caller_unidentified", nativeAdmissionMessage(current?.admission ?? { reason: "session-changed", retryable: false }), false, false);
        };
        const assertSession = () => {
          const refusal = sessionRefusal();
          if (refusal && !refusal.ok) throw new McpToolRefusal(refusal.error, { code: "caller_unidentified", retryable: false });
        };
        revalidateNative = sessionRefusal;
        const initialSessionRefusal = sessionRefusal();
        if (initialSessionRefusal) return initialSessionRefusal;
        const notPermitted = () => {
          outcome = "failure";
          return failure(typedTool, requestId, "recovery_not_permitted", RECOVERY_NOT_PERMITTED, false, true);
        };
        /* A receipt row that cannot be read is exactly "unknown": nothing is
           claimed, dispatched or disclosed on its behalf, and the same key
           answers again once the store can be read. Never a thrown error —
           that would leave the caller with no outcome at all. */
        const unreadableReceipt = (cause: unknown, replayed: boolean): McpToolResult => {
          outcome = "failure";
          const message = cause instanceof Error ? cause.message : String(cause);
          return recoveryAnswer(typedTool, requestId, {
            outcome: "unknown",
            evidence: "mcp-receipt-unreadable",
            reason: `the receipt record for this clientRequestId could not be read (${message}); nothing was claimed, dispatched or disclosed, and its fate stays unknown until the record can be read again under the same key`,
            ids: {},
          }, replayed);
        };
        /* Downstream evidence that has failed to be read is unknown too, with
           the cause on the answer, and never a thrown error. */
        const readEvidence = (bound: McpRequestBinding, legacy: boolean, fenceAdmission = true, spawnClaim?: "held" | "abandoned"): Promise<McpRecoveryEvidence> =>
          tool.recover(bound, {
            legacy,
            context: typedTool === "spawn_agent" ? { ...context, assertCaller: assertSession } : context,
            args: digestArgs,
            ...(inherited ? { inheritedSpawn: true } : {}),
            ...(spawnClaim ? { spawnClaim } : {}),
            ...(fenceAdmission ? {} : { fenceAdmission: false }),
          }).catch((cause: unknown): McpRecoveryEvidence => ({
            outcome: "unknown",
            evidence: "none",
            reason: cause instanceof Error ? cause.message : String(cause),
            ids: {},
          }));
        const terminalResult = terminalReceiptResult;
        const readableStoredResult = async (): Promise<McpToolResult | null> => {
          const current = await store.lookup(key);
          if (!current?.result || current.digest !== digest || !current.binding
            || !sameOwner(current.binding.caller, binding.caller)) return null;
          return current.recoveryResult ?? current.result;
        };
        /* Terminal downstream evidence becomes the row's answer, written
           conditionally: the first terminal answer wins, so a dispatch error
           that arrives after the work was proven delivered — or a late
           original response — can never replace it. Open outcomes are never
           written: the row stays open for the original response. An ordinary
           acceptance keeps its replay while terminal recovery is saved beside it. */
        const answerFromEvidence = async (
          evidence: McpRecoveryEvidence,
          replayed: boolean,
          original?: McpToolResult | null,
          evidenceBinding: McpRequestBinding = binding,
        ): Promise<McpToolResult> => {
          const refusal = sessionRefusal(); if (refusal) return refusal;
          // Read again after the evidence lookup: another process may have
          // settled the operation while this read was pending or unavailable.
          let current: McpReceiptRecord | null;
          try {
            current = await store.lookup(key);
          } catch (cause) {
            return unreadableReceipt(cause, replayed);
          }
          if (current && (!current.binding || !sameCaller(current.binding.caller, evidenceBinding.caller) || current.digest !== digest)) return notPermitted();
          if (typedTool === "spawn_agent" && (JSON.stringify(current?.binding) !== JSON.stringify(evidenceBinding) || sessionRefusal())) return notPermitted();
          // Contradictory ownership never licenses disclosure of cached IDs.
          if (evidence.ownership === "unknown") return recoveryAnswer(typedTool, requestId, evidence, replayed);
          const previous = current?.recoveryResult ?? current?.result ?? original;
          if (terminalResult(previous)) return {
            ...previous,
            ...(recoveryOnly && previous.ok ? {
              recovered: true, outcome: "settled", evidence: "mcp-receipt", nextAction: "follow-disposition",
              ...(!previous.recovered ? {
                original: previous,
                state: typedTool === "spawn_agent"
                  ? (previous.state === "settled" ? "completed" : previous.state)
                  : "delivered",
                ...(["send_message", "send_message_to_orchestrator"].includes(typedTool) ? { resend: "not-needed", duplicateRisk: false } : {}),
              } : {}),
            } : {}),
            replayed: true,
          };
          const answer = recoveryAnswer(typedTool, requestId, evidence, replayed, previous);
          if (evidence.seatMessageFenced && (!current?.binding
            || JSON.stringify(current.binding) !== JSON.stringify(evidenceBinding))) {
            return recoveryAnswer(typedTool, requestId, { outcome: "unknown", evidence: "mcp-receipt",
              reason: "The fenced attempt's receipt changed; look up the original key again.", ids: {} }, replayed);
          }
          if (evidence.outcome !== "settled" && evidence.outcome !== "not-executed" && evidence.outcome !== "history-expired") return answer;
          let stored: McpToolResult;
          try {
            stored = await store.settle(
              key,
              digest,
              answer,
              evidence.outcome === "not-executed" ? "not-executed" : "settled",
              true,
              typedTool === "spawn_agent" || evidenceBinding.target.identity?.startsWith("machine:") ? evidenceBinding : undefined,
            );
          } catch {
            // A failed write can race a successful terminal recovery.
            try {
              const current = await readableStoredResult();
              if (terminalResult(current)) return { ...current, replayed: true };
            } catch { /* The independently read evidence remains available. */ }
            if (evidence.seatMessageFenced) return recoveryAnswer(typedTool, requestId, {
              outcome: "unknown", evidence: "mcp-receipt", reason: "The fenced attempt could not be saved; look up the original key again.", ids: {},
            }, replayed);
            return answer;
          }
          return stored === answer ? answer : { ...stored, replayed: true };
        };
        const recoverRecord = async (record: McpReceiptRecord): Promise<McpToolResult> => {
          const refusal = sessionRefusal(); if (refusal) return refusal;
          const recorded = record.binding;
          if (!recorded) {
            /* A legacy row: claimed before bindings existed, so ownership has
               to come from the downstream record itself or not at all. The
               row stays intact either way; what it holds is disclosed only to
               a caller the durable evidence names as its owner. */
            const evidence = await tool.recover(binding, { legacy: true, context, args: digestArgs });
            if (evidence.ownership !== "established") {
              outcome = "failure";
              return recoveryAnswer(typedTool, requestId, {
                outcome: "unknown",
                evidence: "legacy-receipt-unbound",
                reason: "this clientRequestId was claimed before caller bindings existed and no durable evidence establishes its owner; its fate is unknown",
                ids: {},
              }, true);
            }
            if (record.digest !== digest) {
              outcome = "conflict";
              return failure(typedTool, requestId, "idempotency_conflict", "clientRequestId was already used with different arguments", false, true);
            }
            outcome = evidence.outcome === "unknown" ? "failure" : "replay";
            return recoveryAnswer(typedTool, requestId, evidence, true);
          }
          if (!sameOwner(recorded.caller, binding.caller)) {
            if (!recoveryOnly || typedTool === "send_message_to_orchestrator" || record.digest !== digest
              || !authorizedSuccessor(recorded, binding.caller)) return notPermitted();
            if (typedTool !== "spawn_agent") {
              outcome = "replay";
              return recoveryAnswer(typedTool, requestId, await readEvidence(recorded, false, false), true);
            }
            // Only explicit recovery inherits the original seat's binding.
            // Revalidate the current designation across waits and at disclosure.
            inherited = recorded;
            if (sessionRefusal()) return notPermitted();
            retainResponseAuthority(context, assertSession);
          }
          if (record.digest !== digest) {
            outcome = "conflict";
            return failure(typedTool, requestId, "idempotency_conflict", "clientRequestId was already used with different arguments", false, true);
          }
          // A conflicting persisted key is readable evidence of a mismatch.
          // Refuse it before replaying a result or closing anyone's admission.
          if (typedTool === "spawn_agent" && recorded.downstreamKey !== binding.downstreamKey) {
            outcome = "failure";
            return recoveryAnswer(typedTool, requestId, {
              outcome: "unknown", evidence: "mcp-receipt", reason: "the stored launch key contradicts this request",
              ids: {}, ownership: "unknown", facts: { nextAction: "correct-request" },
            }, true);
          }
          // Older relay bindings omitted gateway authorship. Their cached
          // results may name another author's send and cannot license replay.
          if (typedTool === "send_message_to_orchestrator" && !recorded.sendPayload) return notPermitted();
          if (record.recoveryResult && (record.stage === "not-executed"
            || (!record.recoveryResult.ok && record.recoveryResult.details?.outcome === "history-expired"))) {
            outcome = "replay";
            return { ...record.recoveryResult, replayed: true };
          }
          // A remote acceptance may outlive its pruned delivery history.
          // Revalidate it so ordinary same-key replays also close on expiry.
          const remoteAcceptance = typedTool === "send_message_to_orchestrator"
            && recorded.target.identity?.startsWith("machine:") && record.result?.ok && !terminalResult(record.result);
          const pendingSpawn = typedTool === "spawn_agent" && record.result?.ok
            && !terminalResult(record.recoveryResult ?? record.result);
          if (record.result && (!recoveryOnly || record.stage === "not-executed") && !remoteAcceptance && !pendingSpawn) {
            outcome = "replay";
            return { ...(typedTool === "spawn_agent" ? record.recoveryResult ?? record.result : record.result), replayed: true };
          }
          if (typedTool === "send_message_to_orchestrator" && record.stage === "claimed" && recorded.target.identity?.startsWith("machine:")) {
            // The sender's fence also closes a stalled pre-dispatch owner.
            return answerFromEvidence(await readEvidence(recorded, false), true, record.result, recorded);
          }
          if (record.stage === "claimed") {
            const alive = processOwnerAlive({ ...recorded.owner, token: "" });
            if (typedTool === "spawn_agent") {
              // An independent restore can roll dispatching back to claimed.
              // Only the registry writer can exclude a delayed reservation.
              const evidence = await readEvidence(recorded, false, true, alive ? "held" : "abandoned");
              return answerFromEvidence(evidence, true, record.result, recorded);
            }
            if (!alive) {
              const closed = recoveryAnswer(typedTool, requestId, {
                outcome: "not-executed",
                evidence: "mcp-receipt",
                reason: "the MCP process that claimed this request ended before it dispatched anything; the attempt is permanently closed",
                ids: {},
              }, false);
              let fenced: boolean;
              try {
                fenced = await store.fenceUndispatched(key, digest, closed, recorded);
              } catch (cause) {
                return unreadableReceipt(cause, true);
              }
              if (fenced) {
                outcome = "failure";
                return { ...closed, replayed: true };
              }
              let current: McpReceiptRecord | null;
              try {
                current = await store.lookup(key);
              } catch (cause) {
                return unreadableReceipt(cause, true);
              }
              if (current) return recoverRecord(current);
            }
            outcome = "failure";
            return recoveryAnswer(typedTool, requestId, {
              outcome: "unknown",
              evidence: "mcp-receipt",
              reason: "the claim is held by a live MCP process that has not reported its dispatch; look it up again under the same clientRequestId",
              ids: {},
            }, true);
          }
          const admitted = recorded.target.identity?.startsWith("machine:") && record.result?.ok === true && typeof record.result.operationId === "string";
          const evidence = await readEvidence(recorded, false, !admitted && !(typedTool === "spawn_agent" && record.result));
          outcome = evidence.outcome === "unknown" ? "failure" : "replay";
          return answerFromEvidence(evidence, true, record.result, recorded);
        };
        const retryCandidate = (record: McpReceiptRecord): boolean => !recoveryOnly && record.digest === digest
          && !!record.binding && sameCaller(record.binding.caller, binding.caller)
          && record.binding.toolName === "send_message_to_orchestrator" && !!record.binding.target.identity?.startsWith("machine:")
          && !!record.binding.target.project && record.stage === "not-executed" && retryableSeatFence(record.recoveryResult ?? record.result);
        const claimStartedAt = performance.now();
        if (tool.bindForRecovery) {
          let record: McpReceiptRecord | null;
          try {
            record = await store.lookup(key);
          } catch (cause) {
            return unreadableReceipt(cause, false);
          }
          if (record && !retryCandidate(record)) return recoverRecord(record);
          // An absent lookup is no admission verdict: the original may still
          // arrive. Resolve current names only when this call can admit work.
          if (!recoveryOnly) {
            try {
              const retry = record?.binding;
              const fresh = await tool.bind(retry ? { ...digestArgs, machine: retry.target.identity!.slice(8), project: retry.target.project } : digestArgs);
              if (!identifiedCaller(fresh.caller) || !sameCaller(binding.caller, fresh.caller)) return notPermitted();
              if (invocationProof && fresh.caller.nativeProof !== invocationProof) return failure(typedTool, requestId, "caller_unidentified", nativeAdmissionMessage({ reason: "session-changed", retryable: false }), false, false);
              binding = { ...binding, ...fresh, ...(retry ? { downstreamKey: retry.downstreamKey } : {}),
                ...(fresh.seatMessageFence ? { seatMessageDigest: digest } : {}) };
            } catch (error) {
              return failure(typedTool, requestId,
                error instanceof McpToolRefusal && typeof error.details.code === "string" ? error.details.code : "tool_failed",
                error instanceof Error ? error.message : String(error),
                error instanceof McpUnadmittedRefusal && error.details.retryable === true, false,
                error instanceof McpToolRefusal ? error.details : undefined);
            }
          }
        }
        if (recoveryOnly || tool.authorizeClaim) {
          let record: McpReceiptRecord | null;
          try {
            record = await store.lookup(key);
          } catch (cause) {
            return unreadableReceipt(cause, false);
          }
          phaseDurations.claim = performance.now() - claimStartedAt;
          if (record && !retryCandidate(record)) return recoverRecord(record);
          try {
            await tool.authorizeClaim?.(digestArgs, binding);
          } catch (error) {
            outcome = "failure";
            return failure(typedTool, requestId,
              error instanceof McpToolRefusal && typeof error.details.code === "string" ? error.details.code : "tool_failed",
              error instanceof Error ? error.message : String(error),
              error instanceof McpUnadmittedRefusal && error.details.retryable === true, false,
              error instanceof McpToolRefusal ? error.details : undefined);
          }
          /* Nothing has claimed this key HERE — an observation, never a
             verdict: the original may be a moment from claiming it, in this
             process or another, and a lookup that wrote anything under the
             key would be the claim it promised never to make, cancelling that
             original. Nothing is written, and nothing downstream is read
             either: without a claim there is no durable binding that
             establishes whose work a downstream record under this key would
             be, so an answer built from it could hand one caller another's
             ids. The answer stays unknown while execution remains possible. */
          if (recoveryOnly) {
            outcome = "failure";
            return recoveryAnswer(typedTool, requestId, {
              outcome: "unknown",
              evidence: "none",
              reason: "no claim exists for this clientRequestId yet; nothing was claimed, dispatched or read on its behalf, and the original call may still be on its way, so look it up again under the same key",
              ids: {},
            }, false);
          }
        }
        const beforeClaim = sessionRefusal(); if (beforeClaim) return beforeClaim;
        let claim: ReceiptClaim;
        try {
          if (typedTool === "spawn_agent") binding.claimedAt = new Date().toISOString();
          claim = await store.claim(key, digest, retention, binding, invocationProof || binding.caller.seatEpoch ? assertSession : undefined);
        } catch (cause) {
          const refusal = sessionRefusal(); if (refusal) return refusal;
          return unreadableReceipt(cause, false);
        }
        phaseDurations.claim = performance.now() - claimStartedAt;
        if (claim.kind !== "fresh") {
          let record = claim.record ?? null;
          if (!record) {
            try {
              record = await store.lookup(key);
            } catch (cause) {
              return unreadableReceipt(cause, true);
            }
          }
          if (record) return recoverRecord(record);
          outcome = "failure";
          return recoveryAnswer(typedTool, requestId, { outcome: "unknown", evidence: "mcp-receipt", reason: "the receipt store could not be read consistently", ids: {} }, true);
        }
        const beforeDispatch = sessionRefusal();
        if (beforeDispatch) {
          try {
            if (typedTool === "spawn_agent") {
              // Only this fresh claimant knows it never sent the request.
              // Session failure belongs to this invocation, not the launch.
              const closed = recoveryAnswer(typedTool, requestId, {
                outcome: "not-executed", evidence: "mcp-receipt", ids: {},
                reason: "the caller changed before dispatch and the claim was closed",
              }, false);
              await store.fenceUndispatched(key, digest, closed, binding);
            } else if (binding.target.identity?.startsWith("machine:")) await store.fenceUndispatched(key, digest, beforeDispatch, binding);
            else await store.fenceUndispatched(key, digest, beforeDispatch);
          } catch { /* No dispatch; the live session is still refused. */ }
          return beforeDispatch;
        }
        /* The fence before the one dispatch. Failing here means another
           process closed the attempt between the claim and now. */
        let dispatching: boolean;
        try {
          dispatching = typedTool === "spawn_agent" || binding.target.identity?.startsWith("machine:")
            ? await store.markDispatching(key, digest, binding)
            : await store.markDispatching(key, digest);
        } catch (cause) {
          /* The claim is this process's and stays `claimed`: nothing was
             dispatched, and once this process is gone the row closes as
             not-executed. */
          return unreadableReceipt(cause, false);
        }
        if (!dispatching) {
          let current: McpReceiptRecord | null;
          try {
            current = await store.lookup(key);
          } catch (cause) {
            return unreadableReceipt(cause, true);
          }
          if (current) return recoverRecord(current);
          outcome = "failure";
          return recoveryAnswer(typedTool, requestId, { outcome: "unknown", evidence: "mcp-receipt", reason: "the claim disappeared before dispatch", ids: {} }, true);
        }
        const bindingStartedAt = performance.now();
        let settled: McpToolResult;
        const dispatch: McpDispatchTracker = { attempted: false };
        try {
          const payload = await bindings[typedTool](effectiveArgs, { ...context, binding, dispatch,
            assertCaller: assertSession,
            bindCreatedTarget: async (identity) => {
              if (!store.bindCreatedTarget || !await store.bindCreatedTarget(key, digest, binding, identity)) {
                throw new McpDispatchUncertainError("the created orchestrator recipient could not be durably bound; no message was dispatched");
              }
              binding.target = { ...binding.target, identity };
            },
          });
          settled = {
            ...payload,
            ...(normalized.clamped ? { clamped: normalized.clamped } : {}),
            ok: true,
            toolName: typedTool,
            clientRequestId: requestId,
            replayed: false,
          };
          outcome = "success";
        } catch (error) {
          phaseDurations.binding = performance.now() - bindingStartedAt;
          if (error instanceof McpUnadmittedRefusal && receipts.release) {
            await receipts.release(key, digest, binding);
            outcome = "failure";
            return failure(typedTool, requestId, "tool_failed", error.message, true, false, error.details);
          }
          if (error instanceof McpDispatchUncertainError) {
            /* The request may be on the server. Nothing is written: the row
               stays `dispatching`, which is exactly "unknown" — and every later
               call under this key reads the downstream evidence rather than
               replaying a guess. The evidence is read once now so an answer
               the server already recorded is not withheld. */
            outcome = context.signal?.aborted ? "cancelled" : "failure";
            const evidence = await readEvidence(binding, false);
            const uncertain: McpRecoveryEvidence = evidence.outcome === "unknown"
              ? { ...evidence, reason: `${error.message}; ${evidence.reason ?? "no durable evidence of the request was found yet"}` }
              : evidence;
            return answerFromEvidence(uncertain, false);
          }
          /* Admission identifies work whose outcome still needs evidence.
             Only affirmative pre-dispatch proof closes an attempt. HTTP
             status, error text, and admitted IDs cannot establish termination. */
          outcome = error instanceof DeadlineExceededError ? "deadline" : "failure";
          const refusal = error instanceof McpToolRefusal || error instanceof McpDispatchNotExecutedError ? error.details : {};
          const admitted = typeof refusal.operationId === "string" || typeof refusal.launchId === "string";
          const terminalRefusal = error instanceof McpDispatchSettledRefusalError;
          const proven = terminalRefusal || (!admitted && (
            error instanceof McpDispatchNotExecutedError
            || !dispatch.attempted
          ));
          if (!proven) {
            outcome = context.signal?.aborted ? "cancelled" : "failure";
            const message = error instanceof Error ? error.message : String(error);
            const evidence = await readEvidence(binding, false);
            const uncertain: McpRecoveryEvidence = evidence.outcome === "unknown"
              ? { ...evidence, reason: `${message}; ${evidence.reason ?? "no durable evidence of the request was found yet"}`, ids: evidence.ownership === "unknown" ? {} : { ...stringIds(refusal), ...evidence.ids } }
              : evidence;
            return answerFromEvidence(uncertain, false);
          }
          // Only an explicit retry policy on a typed, proven pre-dispatch
          // refusal can classify it. Unknown failures retain their retry path.
          const namedRefusal = error instanceof McpToolRefusal
            && typeof refusal.code === "string" && typeof refusal.retryable === "boolean";
          const deterministic = namedRefusal && refusal.retryable === false;
          const details: McpToolPayload = {
            ...refusal,
            outcome: terminalRefusal ? "settled" : "not-executed",
            evidence: "dispatch-refused",
            nextAction: terminalRefusal ? "follow-disposition" : deterministic ? "correct-request" : "new-request-permitted",
          };
          settled = failure(
            typedTool,
            requestId,
            (terminalRefusal || namedRefusal) && typeof refusal.code === "string" ? refusal.code : "tool_failed",
            error instanceof Error ? error.message : String(error),
            !terminalRefusal && !deterministic,
            false,
            details,
          );
        }
        phaseDurations.binding = performance.now() - bindingStartedAt;
        const completionStartedAt = performance.now();
        let stored: McpToolResult;
        try {
          stored = await store.settle(
            key,
            digest,
            settled,
            settled.ok || settled.details?.outcome === "settled" ? "settled" : "not-executed",
            false,
            typedTool === "spawn_agent" || binding.target.identity?.startsWith("machine:") ? binding : undefined,
          );
        } catch {
          /* The answer is real whether or not the row took it: the row stays
             `dispatching`, and every later call under the key reads the
             downstream evidence, which is what this answer was made from. */
          phaseDurations.completion = performance.now() - completionStartedAt;
          try {
            const current = await readableStoredResult();
            if (terminalResult(current)) return { ...current, replayed: true };
          } catch { /* The original response remains independently available. */ }
          return settled;
        }
        phaseDurations.completion = performance.now() - completionStartedAt;
        if (stored !== settled) outcome = "replay";
        return stored === settled ? settled : { ...stored, replayed: true };
      };
      const result = (async (): Promise<McpToolResult> => {
        if (recoverable && recoveryStore) return recoverableCall(recoverable, recoveryStore);
        const prepare = bindings[typedTool].prepareAdmission;
        if (prepare) {
          let existing: McpReceiptRecord | null = null;
          if (supportsMcpRecovery(receipts)) {
            try {
              existing = await measure("replay", () => receipts.lookup(key));
            } catch {
              return recoveryAnswer(typedTool, requestId, {
                outcome: "unknown", evidence: "mcp-receipt", reason: "the receipt store could not be read", ids: {},
              }, false);
            }
          }
          if (!existing || existing.digest === digest && existing.stage === "claimed"
            && existing.binding?.localDispatch === true && processIdentityProvenDead(existing.binding.owner)) {
            try {
              await measure("caller", () => prepare(effectiveArgs));
            } catch (error) {
              return failure(typedTool, requestId,
                error instanceof McpToolRefusal && typeof error.details.code === "string" ? error.details.code : "tool_failed",
                error instanceof Error ? error.message : String(error),
                error instanceof McpUnadmittedRefusal && error.details.retryable === true, false,
                error instanceof McpToolRefusal ? error.details : undefined);
            }
          }
        }
        const localStore = retention === "durable" && supportsMcpRecovery(receipts) && !interruptedCallIsRecoverable(typedTool, effectiveArgs) ? receipts : null;
        const appendCaller = localStore && typedTool === "update_task" && binding.taskAppendCaller
          && typeof effectiveArgs.appendLine === "string" && effectiveArgs.refine === undefined
          ? crypto.createHash("sha256").update(binding.taskAppendCaller()).digest("hex") : undefined;
        const localBinding: McpRequestBinding | undefined = localStore ? {
          version: 1, toolName: typedTool, clientRequestId: requestId, localDispatch: true,
          claimGeneration: crypto.randomUUID(),
          ...(appendCaller ? { taskAppendCaller: appendCaller } : {}),
          caller: { kind: "unidentified", conversationId: null, project: null },
          target: { project: null, identity: null }, downstreamKey: key,
          owner: captureProcessIdentity(process.pid), claimedAt: new Date().toISOString(),
        } : undefined;
        const pendingRelease = localStore ? pendingLocalReleases.get(key) : undefined;
        if (pendingRelease && pendingRelease.digest === digest && pendingRelease.store === localStore) {
          try {
            if (await localStore.release?.(key, digest, pendingRelease.binding)) {
              pendingLocalReleases.delete(key);
            } else {
              const current = await localStore.lookup(key);
              if (!current) pendingLocalReleases.delete(key);
              else if (current.digest !== pendingRelease.digest) {
                pendingLocalReleases.delete(key);
                return failure(typedTool, requestId, "idempotency_conflict", "clientRequestId was already used with different arguments", false, true);
              } else if (current.result) {
                pendingLocalReleases.delete(key);
                return { ...current.result, replayed: true };
              } else if (current.digest === digest && current.binding
                && JSON.stringify(current.binding) === JSON.stringify(pendingRelease.binding)
                && (current.stage === "claimed" || current.stage === "dispatching")) {
                return recoveryAnswer(typedTool, requestId, {
                  outcome: "unknown", evidence: "mcp-receipt",
                  reason: "The original invocation proved it never dispatched, but its receipt claim could not yet be released. Retry the same clientRequestId when storage is available.",
                  ids: {},
                }, false);
              } else {
                pendingLocalReleases.delete(key);
              }
            }
          } catch {
            return recoveryAnswer(typedTool, requestId, {
              outcome: "unknown", evidence: "mcp-receipt",
              reason: "The original invocation proved it never dispatched, but receipt cleanup is temporarily unavailable. Retry the same clientRequestId when storage is available.",
              ids: {},
            }, false);
          }
        }
        const interruptedAnswer = () => {
          const read = typedTool === "update_task" ? "get_task" : typedTool === "create_task" ? "list_tasks" : "original-key-lookup";
          return failure(toolName, requestId, "outcome_unknown",
            `The previous call has no committed operation receipt; execution is uncertain. Read ${read} to resolve its outcome and retain the original clientRequestId.`,
            false, true, { outcome: "unknown", nextAction: read, evidence: "mcp-receipt" });
        };
        const beforeClaim = context.boardRead || checkReceiptAccess ? () => {
          context.boardRead?.assert();
          assertReceiptIdentity();
          checkReceiptAccess?.();
        } : undefined;
        const claim = await measure("claim", () => {
          beforeClaim?.();
          return receipts.claim(key, digest, retention, localBinding, beforeClaim);
        }).catch((error: unknown) => {
          if (error instanceof McpToolRefusal) return error;
          throw error;
        });
        if (claim instanceof McpToolRefusal) return boardReadFailure(typedTool, effectiveArgs, claim);
        context.boardRead?.assert();
        curatorApply?.assertCurrent();
        if (curatorApply && claim.kind !== "fresh") {
          // The editorial operation proves its own caller, canonical project
          // and arguments after an alias changes. Only that witness can answer.
          const saved = curatorApply.recoverCommitted();
          curatorApply.assertCurrent();
          if (saved) {
            outcome = "replay";
            return { ...saved, ok: true, toolName: typedTool, clientRequestId: requestId, replayed: true };
          }
          if (claim.kind !== "conflict") {
            outcome = "pending";
            return interruptedAnswer();
          }
        }
        if (claim.kind === "conflict") {
          outcome = "conflict";
          if (claim.record?.digest === argumentDigest && !claim.record.result) return interruptedAnswer();
          return receiptConflict(toolName, requestId);
        }
        // An older worker may already have written an unmarked append. Only
        // dispatches that promised an atomic task receipt can re-enter safely.
        const appendBinding = claim.kind === "fresh" ? localBinding
          : claim.kind === "pending" && claim.record?.stage === "dispatching" ? claim.record.binding : undefined;
        const appendGeneration = appendCaller && appendBinding?.taskAppendCaller === appendCaller ? appendBinding.claimGeneration : undefined;
        // An unsettled rotation recovers through the Viewer under its original
        // project and seat key; see rotationOutcomeOpen.
        const rotationRecovery = typedTool === "rotate_orchestrator" && effectiveArgs.closeStuckIntent === undefined
          && (claim.kind === "pending" || claim.kind === "replay" && rotationOutcomeOpen(effectiveArgs, claim.result));
        if (claim.kind === "pending" && !appendGeneration && !rotationRecovery && !interruptedCallIsRecoverable(typedTool, effectiveArgs)) {
          outcome = "pending";
          unfinishedAgeMs = claim.unfinishedAgeMs;
          return interruptedAnswer();
        }
        // Historical interruption answers establish no execution outcome, even
        // when an older adapter persisted the answer itself.
        if (claim.kind === "replay" && !claim.result.ok && claim.result.code === "call_interrupted" && !rotationRecovery) {
          outcome = "pending";
          return interruptedAnswer();
        }
        // Earlier clients settled transport timeouts as retryable failures.
        // The Viewer publication lock and payload digest make recovery safe.
        const retryPrototypePublication = typedTool === "publish_prototype_review"
          && claim.kind === "replay" && !claim.result.ok && claim.result.retryable;
        const retryDeployment = typedTool === "deploy_exact_sha" && claim.kind === "replay"
          && (claim.result.ok ? scope === null && claim.result.state === "accepted" && claim.result.wakeOnSettle === false : (
            claim.result.code === "tool_failed" && claim.result.retryable
              && claim.result.error.startsWith("Viewer control")
            || claim.result.code === "outcome_unknown" && claim.result.details?.outcome === "unknown"
          ));
        const retryBusyDeployment = typedTool === "deploy_exact_sha" && claim.kind === "replay"
          && claim.result.ok && claim.result.state === "busy";
        const retryViewerClaim = VIEWER_CLAIMED_TOOLS.has(typedTool) && claim.kind === "replay" && !claim.result.ok
          && (claim.result.code === "outcome_unknown" && claim.result.details?.outcome === "unknown"
            || claim.result.code === "send_uncertain");
        // A recorded bridge report owns its row deduplication and bot send key.
        // Re-enter its binding to reconcile pending Telegram bookkeeping. The
        // code is read as well as `retryable`, because a receipt settled before
        // its code became retryable still says false.
        const bridgeTelegram = typedTool === "bridge_report" && claim.kind === "replay" && claim.result.ok
          && isRecord(claim.result.destinations) && isRecord(claim.result.destinations.telegram)
          ? claim.result.destinations.telegram : null;
        const retryBridgeReport = bridgeTelegram && (bridgeTelegram.state === "pending"
          || bridgeTelegram.state === "failed" && (bridgeTelegram.retryable === true || isRetryableReportSend(bridgeTelegram.code))
          || isRecord(bridgeTelegram.bookkeeping));
        const legacyFileConfirmation = claim.kind === "replay" && fileSend
          && !claim.result.ok && isRecord(claim.result.details) && Object.hasOwn(claim.result.details, "confirmation");
        if (legacyFileConfirmation) {
          outcome = "replay";
          return failure(typedTool, null, "send_uncertain",
            "This legacy file-send approval receipt is retired. Inspect the destination before starting a new send; this replay will not send the file.",
            false, true, { outcome: "unknown", nextAction: "inspect-destination" });
        }
        if (claim.kind === "replay" && !retryPrototypePublication && !retryDeployment && !retryBusyDeployment && !retryViewerClaim && !retryBridgeReport
          && !rotationRecovery) {
          const replayStartedAt = performance.now();
          const replayed = { ...claim.result, replayed: true };
          phaseDurations.replay = performance.now() - replayStartedAt;
          outcome = "replay";
          return replayed;
        }
        // A settled row asked again holds no claim to mark; completion replaces it.
        if (localStore && claim.kind === "fresh") {
          let dispatchMarked: boolean;
          try {
            dispatchMarked = await localStore.markDispatching(key, digest);
          } catch {
            /* The binding is below this await, so even a lost acknowledgement
               after the marker commit proves this invocation sent nothing.
               Release only its owner-bound claim; an unreadable or retained
               row remains uncertain and cannot invite a retry. */
            let released = false;
            let canRelease = !appendGeneration;
            try {
              // A competing retry can enter the task transaction as soon as an
              // atomic append's marker commits, even if its await rejected.
              if (appendGeneration) {
                const current = await localStore.lookup(key);
                canRelease = current?.stage === "claimed" && current.binding?.claimGeneration === appendGeneration;
              }
              if (canRelease) released = await localStore.release?.(key, digest, localBinding) ?? false;
            } catch { /* Confirm below before offering a retry. */ }
            if (canRelease && !released && localBinding) pendingLocalReleases.set(key, { digest, binding: localBinding, store: localStore });
            if (released) {
              return failure(typedTool, requestId, "not_executed",
                "The local dispatch marker could not be recorded; no binding ran. Retry with the same clientRequestId.",
                true, false, { outcome: "not-executed", evidence: "dispatch-refused", nextAction: "retry-same-key" });
            }
            try {
              const current = await localStore.lookup(key);
              if (!current) {
                pendingLocalReleases.delete(key);
                return failure(typedTool, requestId, "not_executed",
                  "The dispatch marker was not committed and no binding ran. Retry with the same clientRequestId.",
                  true, false, { outcome: "not-executed", evidence: "dispatch-refused", nextAction: "retry-same-key" });
              }
              if (current.digest !== digest) {
                pendingLocalReleases.delete(key);
                return failure(typedTool, requestId, "idempotency_conflict", "clientRequestId was already used with different arguments", false, true);
              }
              if (current.result) {
                pendingLocalReleases.delete(key);
                return { ...current.result, replayed: true };
              }
            } catch { /* Unavailable evidence stays unknown. */ }
            return recoveryAnswer(typedTool, requestId, {
              outcome: "unknown", evidence: "mcp-receipt",
              reason: "The local dispatch marker failed and the claim could not be released or confirmed. Read the original request receipt before retrying.",
              ids: {},
            }, false);
          }
          if (!dispatchMarked) {
            const current = await localStore.lookup(key);
            if (current && current.digest !== digest) {
              pendingLocalReleases.delete(key);
              return failure(typedTool, requestId, "idempotency_conflict", "clientRequestId was already used with different arguments", false, true);
            }
            if (current?.result) {
              pendingLocalReleases.delete(key);
              return { ...current.result, replayed: true };
            }
            if (!current) pendingLocalReleases.delete(key);
            return recoveryAnswer(typedTool, requestId, {
              outcome: "unknown", evidence: "mcp-receipt", reason: "the claim changed before local dispatch", ids: {},
            }, true);
          }
        }
        curatorApply?.assertCurrent();
        let settled: McpToolResult;
        let unadmitted = false;
        const bindingStartedAt = performance.now();
        try {
          context.boardRead?.assert();
          try { checkReceiptAccess?.(); }
          catch (error) {
            // Only a fresh claim belongs to this invocation. Existing claims
            // may describe work already performed by the original caller.
            if (claim.kind === "fresh" && !appendGeneration) {
              let released = false;
              try { released = await receipts.release?.(key, digest, localBinding) ?? false; }
              catch { /* Retain the pre-dispatch proof for the original caller. */ }
              if (!released && localStore && localBinding) pendingLocalReleases.set(key, { digest, binding: localBinding, store: localStore });
            }
            return boardReadFailure(typedTool, effectiveArgs, error);
          }
          /* The repeat of an accepted rotation addresses the canonical project
             its first answer recorded, whatever the name resolves to now. */
          const dispatchArgs = rotationRecovery && claim.kind === "replay" && claim.result.ok && typeof claim.result.project === "string"
            ? { ...effectiveArgs, project: claim.result.project } : effectiveArgs;
          const payload = await bindings[typedTool](dispatchArgs, typedTool === "deploy_exact_sha" && (retryDeployment || claim.kind === "pending")
            ? { ...context, priorAttemptUncertain: true,
              ...(retryDeployment && claim.result.ok && claim.result.state === "accepted"
                && typeof claim.result.deploymentId === "string" && typeof claim.result.revision === "string"
                ? { priorAcceptedDeployment: { deploymentId: claim.result.deploymentId, revision: claim.result.revision } } : {}) }
            : appendGeneration ? { ...context, taskAppendGeneration: appendGeneration } : context);
          unadmitted = typedTool === "deploy_exact_sha" && payload.state === "busy" && payload.outcome === "not-executed";
          settled = {
            ...payload,
            ...(normalized.clamped ? { clamped: normalized.clamped } : {}),
            ok: true,
            toolName: typedTool,
            clientRequestId: requestId,
            replayed: false,
          };
          outcome = "success";
        } catch (error) {
          if (retryBridgeReport && claim.kind === "replay" && error instanceof McpUnadmittedRefusal) {
            // A refused recovery attempt cannot undo the recorded report.
            outcome = "replay";
            return { ...claim.result, replayed: true };
          }
          const reason = context.signal?.aborted ? context.signal.reason : error;
          outcome = reason instanceof DeadlineExceededError
            ? "deadline"
            : context.signal?.aborted
              ? "cancelled"
              : "failure";
          if (appendGeneration && !(error instanceof McpTaskAppendRefusal)) {
            // A timeout or store error can arrive after the task commit.
            // Leave the dispatch open for the original key to read or finish.
            if (error instanceof McpToolRefusal) return boardReadFailure(typedTool, effectiveArgs, error);
            return recoveryAnswer(typedTool, requestId, {
              outcome: "unknown", evidence: "task-append-receipt", reason: "the task transaction did not return its receipt; retry with the same clientRequestId", ids: {},
            }, claim.kind === "pending");
          }
          if (typedTool === "publish_prototype_review" && error instanceof McpPrototypePublicationPendingError) {
            return failure(typedTool, requestId, "publication_in_progress",
              `${error.message}; publication may still be running. Retry with the same clientRequestId to obtain its reviewId`,
              true, false, { outcome: "unknown", nextAction: "retry-same-key" });
          }
          if (typedTool === "deploy_exact_sha" && error instanceof McpDeploymentPendingError) {
            /* Leave the claim pending: a same-key replay must run the
               admission lookup again after its store recovers. */
            return failure(typedTool, requestId, "outcome_unknown",
              `${error.message}; deployment admission may have completed. Read deployment_status and replay only the original clientRequestId to resolve the admitted deployment.`,
              false, false, { outcome: "unknown", nextAction: "retry-same-key", reconciliationBudgetMs: 5000 });
          }
          const taskCode = (typedTool === "create_task" || typedTool === "update_task")
            && error instanceof McpToolRefusal && typeof error.details.code === "string"
            && (error.details.code.startsWith("TASK_") || error.details.code.startsWith("maintainer_")) ? error.details.code : null;
          /* A Telegram bot refusal answers with the bot's own code and its own
             retryable: a generic retryable tool_failed after send_uncertain
             would invite the double post the bot refuses to risk. */
          /* bridge_report's one refusal (a report with nothing left after the
             privacy scrub) names its code the same way: the same call fails the
             same way, so it is not retryable as sent. */
          const botRefusal = (typedTool === "telegram_bot_send" || typedTool === "telegram_bot_send_media" || typedTool === "telegram_bot_send_document"
            || typedTool === "telegram_bot_reactions" || typedTool === "telegram_bot_set_reaction" || typedTool === "bridge_report") && error instanceof McpToolRefusal
            && typeof error.details.code === "string" && typeof error.details.retryable === "boolean"
            ? { code: error.details.code, retryable: error.details.retryable } : null;
          /* Named issue, workspace, cross-project and orchestrator refusals preserve the
             server's cause and whether the same call can succeed later. */
          const namedRefusal = error instanceof McpToolRefusal && typeof error.details.code === "string" && typeof error.details.retryable === "boolean"
            && (error instanceof McpUnadmittedRefusal || BOARD_READ_TOOLS.has(typedTool) || typedTool === "issue_report" || typedTool === "github_app_connect" || typedTool === "relay_clones" || typedTool === "link_check_address" || typedTool === "link_propose" || typedTool === "link_share_project" || typedTool === "message_receipt" || typedTool === "request_secret" || typedTool === "leave_lesson" || typedTool === "pipeline_action" || error.details.code === "cross_project_refused" || error.details.code === "workspace_forbidden"
              || ["create_orchestrator", "rotate_orchestrator", "ask_orchestrator_in_parallel", "deploy_exact_sha", "close_deployment_work", "legatus_decide", "set_form_deadline", "record_operator_decision"].includes(typedTool)
              || error.details.code === "CONVERSATION_NOT_FOUND" && error.details.retryable === false)
            ? { code: error.details.code, retryable: error.details.retryable } : null;
          const retiredRefusal = error instanceof McpToolRefusal
            && (error.details.code === "FLOW_RETIRED" || error.details.code === "STAGE_KIND_RETIRED")
            ? { code: error.details.code, retryable: false } : null;
          const stageReportRefusal = typedTool === "stage_report" && error instanceof McpToolRefusal
            && ["STAGE_REPORT_SETTLED", "STAGE_REPORT_NOT_AN_ATTEMPT", "STAGE_REPORT_NOT_HELD",
              "STAGE_REPORT_SUPERSEDED", "STAGE_REPORT_NOT_A_RUN_STAGE", "STAGE_REPORT_INVALID", "STAGE_REPORT_CONTRADICTORY"].includes(String(error.details.code))
            ? { code: String(error.details.code), retryable: false } : null;
          /* The state lock refused this binding before any store of this
             process admitted a writer for it, and the tool's effects live in
             those stores: nothing was written, so the key is given back. */
          const deferred = STORE_ONLY_MUTATING_TOOLS.has(typedTool) ? deferredBeforeAnyWriter(error) : null;
          unadmitted = error instanceof McpUnadmittedRefusal || deferred !== null;
          // Tools without a downstream recovery reader still preserve an
          // uncertain dispatch as unknown. Cache that answer under the original
          // key so replay cannot repeat a possibly executed control.
          settled = error instanceof McpDispatchUncertainError
            ? recoveryAnswer(typedTool, requestId, {
              outcome: "unknown",
              evidence: "dispatch-uncertain",
              reason: `${error.message}; execution remains possible, so look up this call under the same clientRequestId; do not repeat it with a new key`,
              ids: stringIds(error.details),
            }, false)
            : failure(
            typedTool,
            requestId,
            taskCode ?? retiredRefusal?.code ?? stageReportRefusal?.code ?? botRefusal?.code ?? namedRefusal?.code ?? (deferred ? "store_busy" : "tool_failed"),
            error instanceof Error ? error.message : String(error),
            deferred ? true : retiredRefusal || stageReportRefusal ? false : botRefusal ? botRefusal.retryable : namedRefusal ? namedRefusal.retryable : taskCode === null,
            false,
            error instanceof McpToolRefusal ? error.details : undefined,
          );
        } finally {
          phaseDurations.binding = performance.now() - bindingStartedAt;
        }
        /* #863: a caller that has already given up gets no receipt row. The
           completion write serializes the whole result and persists it, which on
           a large read is exactly the cost the deadline existed to stop — and it
           would burn the clientRequestId on an answer nobody received, so the
           obvious retry would replay a stale timeout forever. The claim is left
           unsettled instead, which is what "the previous call did not finish"
           already means: a retry reports an uncertain outcome until the
           bounded lease sweeps the row so the id comes back.

           Bounded reads only. `pruneBoundedReceipts` deletes an unsettled claim
           exclusively for `retention = 'bounded'` — durable mutation claims never
           enter that expiry path by design — so skipping the write for a
           mutating tool would strand a permanent `result_json IS NULL` row and
           make its clientRequestId remain uncertain forever. A mutation
           that was abandoned still settles, as it did before.

           Every outcome that produced a real answer still writes, so idempotent
           replay of a completed call is untouched. */
        if (retention === "bounded" && (outcome === "deadline" || outcome === "cancelled")) return settled;
        // Wake recovery cannot undo a committed admission. Refuse this call
        // without replacing the accepted receipt needed by a later authorized
        // replay, including when authority disappears during an awaited write.
        if (retryDeployment && claim.kind === "replay" && claim.result.ok && !settled.ok) return settled;
        /* #1766: a refusal the binding proved happened before admission is not
           this request's answer for ever. Nothing was created, reserved or
           dispatched, so the claim is dropped rather than settled and the same
           clientRequestId runs the operation again — which is what `retryable`
           promised. A store that cannot release falls back to settling, the
           behaviour every refusal had before. A release that finds the row
           already settled (another process answered under this key) changes
           nothing and this answer still stands for the caller. */
        if (unadmitted && receipts.release) {
          const releaseStartedAt = performance.now();
          await receipts.release(key, digest, localBinding);
          phaseDurations.completion = performance.now() - releaseStartedAt;
          return settled;
        }
        // Preserve the curator committed witness if disclosure authority changes.
        curatorApply?.assertCurrent();
        context.boardRead?.assert();
        settled = bindMcpPageCursorResult(typedTool, settled, pageCaller);
        if (appendGeneration && localStore) {
          const answer = settled;
          try {
            settled = await measure("completion", () => localStore.settle(key, digest, answer, answer.ok ? "settled" : "not-executed", false, appendBinding ?? undefined));
          } catch {
            // The task transaction already saved this answer. The next caller
            // can recover it even if the outer MCP receipt is still pending.
          }
          if (claim.kind === "pending" || settled !== answer) {
            outcome = "replay";
            settled = { ...settled, replayed: true };
          }
        } else {
          await measure("completion", () => receipts.complete(key, digest, settled, retention));
        }
        context.boardRead?.assert();
        curatorApply?.assertCurrent();
        try {
          checkReceiptAccess?.();
        } catch {
          // The effect has already happened. Keep its durable receipt settled,
          // and give the changed caller only a bounded recovery instruction.
          return failure(typedTool, requestId, "outcome_unknown",
            "The operation completed, but caller authority changed before its result could be disclosed. Look up the original clientRequestId.",
            false, false, { outcome: "unknown", nextAction: "original-key-lookup" });
        }
        return settled;
      })();
      inFlight.set(key, { digest, result });
      try {
        const answered = await result;
        curatorApply?.assertCurrent();
        return finish(revalidateNative() ?? disclose(answered), outcome, unfinishedAgeMs);
      } catch (error) {
        if (!curatorApply) throw error;
        try {
          curatorApply.assertCurrent();
          const saved = curatorApply.recoverCommitted();
          if (saved) return finish({ ...saved, ok: true, toolName: typedTool, clientRequestId: requestId, replayed: false }, "success");
        } catch (cause) { error = cause; }
        return finish(failure(typedTool, requestId,
          error instanceof McpToolRefusal && typeof error.details.code === "string" ? error.details.code : "outcome_unknown",
          error instanceof Error ? error.message : String(error), false, false,
          error instanceof McpToolRefusal ? error.details : { outcome: "unknown", nextAction: "original-key-lookup" }), "failure");
      } finally {
        if (inFlight.get(key)?.result === result) inFlight.delete(key);
      }
      } finally { finishReceipt(); }
      } finally {
        const totalMs = performance.now() - callStartedAt;
        if (totalMs >= 2_000) {
          // Process identity and fixed vocabulary only: no request keys,
          // arguments, account identities or error text.
          // http is a subphase of binding; these wall times are not additive.
          phaseDurations.serviceTotal = totalMs;
          console.error(`[mcp slow] pid=${process.pid} role=${blockingWaitRole()} tool=${typedTool} ${MCP_TIMING_PHASES
            .map(phase => `${phase}Ms=${Math.round(phaseDurations[phase] ?? 0)}`).join(" ")}`);
        }
      }
    },
  };
  const paged = withMcpPageCursors({ callTool: async (tool, args, context) => {
    const finish = (MCP_TOOL_NAMES as readonly string[]).includes(tool)
      ? trackMcpClaim(`${tool}:${clientRequestId(args) ?? "unkeyed"}`) : () => {};
    try {
      return await runWithMcpCallerResolution(() => service.callTool(tool, args, context));
    } finally { finish(); }
  } });
  return { replayTool: (tool, args, context) => service.replayTool!(tool, args, context), callTool: async function callTool(tool: string, args: McpToolArgs, context: McpToolCallContext = {}): Promise<McpToolResult> {
    const fileRefusal = telegramFileRequestIdRefusal(tool, args);
    if (fileRefusal) return fileRefusal;
    const board = BOARD_READ_TOOLS.has(tool);
    // Establish native proof and the canonical board before cursor filter matching.
    if (board && "nativeCallerProof" in args) {
      const { nativeCallerProof, ...logicalArgs } = args;
      if (nativeCallerProof !== undefined && (typeof nativeCallerProof !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(nativeCallerProof))) {
        return failure(tool, clientRequestId(args), "invalid_request", "nativeCallerProof must be a hook-generated proof; do not invent or copy it", false);
      }
      return runWithNativeCallProof(typeof nativeCallerProof === "string" ? nativeCallerProof : undefined, tool, logicalArgs,
        () => callTool(tool, logicalArgs, context));
    }
    const curatorResponse = context.curatorResponse ?? (tool === "curate_rules" ? {} : undefined);
    const authority = context.responseAuthority ?? { checks: [] };
    context = { ...context, responseAuthority: authority, curatorResponse };
    try {
      if (board) {
        const boardRead = runWithMcpCallerResolution(() => bindings[tool as McpToolName].captureBoardRead?.(args, context));
        if (boardRead) {
          context = { ...context, boardRead };
          args = { ...args, project: boardRead.project };
          retainResponseAuthority(context, boardRead.assert);
          boardRead.assert();
        }
      }
      const result = await paged.callTool(tool, args, context);
      return responseAuthorityResult(tool, args, authority, curatorDisclosureResult(tool, args, curatorResponse, result));
    } catch (error) {
      if (board) return responseAuthorityResult(tool, args, authority, boardReadFailure(tool, args, error));
      throw error;
    }
  } };
}

/**
 * The original-key recovery contract (#1490), published on both mutations
 * whose response can be lost after the server may already hold the request.
 */
export const RECOVERY_CONTRACT_DESCRIPTION = [
  "Recovery under the ORIGINAL `clientRequestId` (#1490): the claim is bound server-side to the calling conversation, its project, the canonical target and the exact downstream key BEFORE the one dispatch, and the request is sent exactly once — never re-POSTed after it may have reached Delegatus.",
  "Repeat the same call with the same arguments (with or without `recoveryOnly: true`) to learn what became of it. A fresh ordinary call claims and dispatches once; an existing claim is answered by READING the durable downstream record, never by dispatching again; `recoveryOnly: true` never claims an absent key or starts any work. Changed arguments under an existing key are an `idempotency_conflict`; another caller or project is refused without disclosure, and a caller whose identity the server cannot establish is refused (`caller_unidentified`) before anything is claimed or dispatched.",
  "The answer's `outcome` is closed: `accepted` (durably admitted, with its actual ids), `in-flight` (executing), `settled` (terminal, with the actual state and resend guidance), `not-executed` (the server proves dispatch never began and the attempt is permanently closed), or `unknown` (timeout, interrupted claim, an unreadable receipt record, unreadable or ambiguous evidence, or absence while execution is still possible). `nextAction` says what is permitted: on `unknown`, `accepted` and `in-flight` ONLY another lookup under the same key — `retryable` never means a new key may be used, and nothing is ever redelivered automatically. `message_receipt(operationId)` remains available for an accepted send.",
  "A remote seat relay whose sender outbox row is absent stays unknown for up to 30 seconds from its claim. Recovery then atomically fences that admission and returns not-executed with state not-delivered, hop mcp-to-outbox, resend safe and nextAction retry-same-key. Recovery-only calls retain that answer. The next ordinary call with identical arguments and the original clientRequestId may retry; the old attempt stays fenced and all admitted copies share one peer message id.",
  "For a direct `send_message`, a refused TCP connection is retried within the call only when the kernel proves no request was sent. If every attempt is refused, the unadmitted claim is released: the answer gives `outcome: not-executed`, `evidence: not-admitted` and `nextAction: retry-same-key`, and the caller may repeat the identical call under its original key. This exception never applies after a timeout, reset, proxy error or unreadable answer, when the request may have reached Delegatus.",
].join(" ");

const telegramPlainFormat = 'Plain renders [name](tg://user?id=123) and [label](URL) for HTTP(S), other Markdown stays literal, and HTML mentions use <a href="tg://user?id=123">name</a>.';

const TOOL_DESCRIPTIONS: Record<McpToolName, string> = {
  link_check_address: "Check this install's public address, the one another Delegatus install links to. Only the designated seat itself or the operator's own session may ask. Runs the same check as Linked installs and answers the saved address, the result, whether this install can accept a link now, the corrected Caddy and nginx configuration when a proxy fails the check, the linked machines with this project's sharing state, and link proposals. It saves no address and changes no setting; the operator saves an address in Linked installs.",
  link_propose: "Propose linking this install to another one at its https address. Only the designated seat itself or the operator's own session may ask. Pass address, optionally name for the other machine, and project (this project) to share it on both machines with the same confirmation. Delegatus asks the other install for a request and publishes one decision form whose link opens the confirmation there; after the operator presses Link on that page (and, for an address this install has no link record of, the operator allows it on the form here; on a team install an owner chooses the link on the form), this install collects the code and links by itself and tells the project's seat. No code is ever shown, typed or returned, and you do not open the link. The same address while a proposal waits answers with that proposal and its form. A proposal expires after 10 minutes. No wait parameter.",
  link_share_project: "Share a project with the linked machines. Only the designated seat itself or the operator's own session may ask; a seat shares only its own project. Pass project as a repository key or name, default this project, and machine to report one linked machine. Sharing is per project and reaches every linked machine; the other side shares it too before boards and seat messages cross. On a team install sharing is the owner's and this tool refuses. Answers each machine's state: linked, only-here or only-there.",
  github_app_connect: "Ask once to connect a GitHub repository or grant missing App permissions. Only the designated seat itself or the operator's own session may ask. Pass repository as owner/name or a GitHub URL, optionally owner for a bare name, and permissions as a map of GitHub permission keys to read or write (default contents/write, pull_requests/write, metadata/read). Delegatus sends one decision form with the required GitHub links, then checks for up to 24 hours, proves the credential and declares the repository. It never changes App settings or installs the App itself. When the repository belongs to the calling project, follow the GitHub steps; Delegatus verifies the grant and completes without another answer. For a different project's repository, follow the links and choose Connect in the form. The same clientRequestId replays its first answer; a fresh id reads an open request's current state without a second form. Completion goes to the project's current seat. Running agents retain their launch environment. No wait parameter.",
  pipeline_checks: "Choose Cloud or local checks for a pipeline stage, lane or its project default. Stage scope requires stageId. Cloud is the default. A null execution restores inheritance. The voice companion can ask its project orchestrator to change this setting.",
  list_unknown_launch_claims: "List unresolved spawn keys for the current project seat and its predecessors. Pass nextCursor as cursor to continue. Recover each with the original arguments and recoveryOnly: true.",
  spawn_agent: [
    "New launch reservations close after two minutes. Recover under the original key to find the launch or confirm that admission was fenced. A successor seat can use recoveryOnly: true.",
    "Create a Delegatus-managed agent conversation and return its durable conversation and launch ids.",
    'For role: "deployer", pass top-level confirm: "deploy" and quote the operator\'s approval in the brief. Only the target project\'s designated orchestrator seat or the operator\'s own session may launch a deployer; other callers are refused before any request is claimed. Other roles ignore confirm.',
    "Pass `taskId` to admit the agent onto an existing board task (#1720), reviewers included. A launch that names none joins the tasks held by the parent it names (`parentConversationId`, `src` or `parent`) and by the conversation it `reviews`; naming neither, or when neither holds a task, it is given a named task of its own — a duplicate card.",
    "When a turn of the new agent ends, Delegatus sends you, the caller, one message from it: its title and id, how long it ran, its Verdict line first, and its final message (up to 4 KB). Briefs need no 'report back' line. Pass `notifyLauncher: false` to turn this off; the answer's `launcherNotice` says whether it is on.",
    RECOVERY_CONTRACT_DESCRIPTION,
  ].join(" "),
  send_message: [
    "Deliver a message to a Delegatus conversation through its registered runtime host.",
    "A reclaimed conversation host is resumed after the instruction is durably reserved, and the delivery queue keeps that single operation through publication.",
    "The answer reports acceptance. `outcome` is `held`, `queued` or `delivering` until the delivery record settles, and `settled` says whether arrival is established. Hold `operationId` and ask `message_receipt` what became of it — never treat an unsettled outcome as terminal, and never re-send an unsettled operation, because a send whose fate is unknown can be delivered twice.",
    RECOVERY_CONTRACT_DESCRIPTION,
  ].join(" "),
  message_receipt: [
    "Answer what became of one accepted send by the exact `operationId` from the send acknowledgement. OPERATION_UNKNOWN is a non-retryable lookup refusal. Check the original acknowledgement and recover under its original key.",
    "For a linked `seatmsg_` operation, the destination is the remote project seat. State `queued` means it is waiting in the link outbox. State `accepted` confirms remote admission for delivery to that seat. To reach Legatus, " + LEGATUS_ROUTE + ".",
    "For a direct conversation send, `state` is `delivered`, `failed` or `in-flight`, reconciled against the durable delivery journal. A later receipt can resolve an in-flight send to delivered or failed.",
    "`resend` says what is safe to do next: `not-needed` (it arrived), `safe` (the record proves it never executed and it is fenced, so the same instruction may be sent again), or `verify-first` (`duplicateRisk` is true — delivery began, or nothing proves it did not, so check the recipient before sending again).",
    "A resend is a NEW `send_message` under a NEW `clientRequestId`: the settled operation is fenced, so repeating the original `clientRequestId` replays that settled answer instead of delivering anything.",
    "`delivery: \"interrupt-then-turn-started\"` with `interruptedTurnId` means the recipient's engine cannot steer (Copilot), so your message interrupted its running turn and started the next one; it is present while that delivery is in flight and after it settles, and absent on every other send.",
    "`closedAs: { outcome: \"superseded-by-rotation\" }` means the send was never confirmed and its recipient was a seat conversation a rotation replaced a day or more earlier, so its alarm closed; the state stays unconfirmed, never delivered.",
    "An open send's `progress` names its `waitReason` with a `detail`, `ageMs` since admission and `waitingForMs` in that reason; `awaiting-turn` means it starts the recipient's next turn, and its `detail` names a recipient turn the send cannot join and why.",
    "The `operationId` a `conversation_action` returned (interrupt, kill, compact, answer) answers here too, with `control: true`, its journal `status` and `reason`, and `state` `settled` or `in-flight`.",
  ].join(" "),
  create_task: [
    "Compact acknowledgement by default with ids, revision and changedFields; full:true includes the complete record.",
    "Create a durable board task. Give every promise a future dueAt. Pass dueTz with dueAt when creating the task. A promise within an existing outcome is an open step on that task, whose dueAt must be no later than the earliest open promise.",
    "When work stops, set hold with its kind and one-line reason, plus a reference or until date when relevant. Kind operator moves the task to Waiting for an action only the operator can take, such as answering a published decision form or supplying access or a setting they control. Other kinds keep the task in its work column. Delegatus brings the wait back to the seat when it clears or nobody carries it. Use worker for a free worker slot and resource for machine capacity. Clear or update the hold when work resumes.",
    "Use steps for partial outcomes: each step has a stable id, human text, declared state, and optional pipeline, issue or PR reference; attach hold to an open step when it waits.",
    "`text` is written for the HUMAN who reviews the board: a title of 3 to 10 words on the first line, then at most a few plain sentences saying what the work has to achieve. A role name, a stage id, a prompt excerpt or a state dump is not a title.",
    "Everything an AGENT needs and the operator does not (the prompt, the working context, the rules, the ids, the file fences, a state card) goes in `details`, condensed. The card and the task's opened view show it behind one collapsed Details row, so long agent text costs the operator one line instead of the whole description.",
    "Write `text` in the operator's interface language (operatorLocale in get_orchestrator); `details` stays in whatever language serves the agent. A `text` in another language is stored with a warning.",
    "Pass `icon` (a lucide icon name) and `color` on every task you create, both picked by the rule below, so the card reads at a glance.",
    renderTaskColorRule(),
    renderTaskPriorityRule(),
  ].join(" "),
  update_task: [
    "The orchestrator may set or correct the task summary with summary; null clears it.",
    "Compact acknowledgement by default with ids, revision and changedFields; full:true includes the complete record.",
    "Give an undated open task a dueAt when you touch it. Reschedule with a future dueAt and dueReason (1 to 200 UTF-16 code units after trimming) when moving a passed date later; this records a slip. Moves to an earlier instant count nothing, and so do moves ahead of the date on a task that slipped less than twice. Only the operator may clear a date. Keep the task due no later than its earliest open promise.",
    "A date stops moving. For a task that has slipped twice, any later date counts as a move and needs dueStep, the concrete step it buys: launch (the pipelineId you launched), merge (the pr, or the pipelineId that will merge) or close. From the fifth move a later date is refused: finish the task (status done) or close it (status done with a note). The operator is not bound.",
    "Update a durable board task. Orchestrators and stage agents: set note whenever the situation changes — why it is parked, what or whom it waits for, or what runs now. Keep it current in one or two short plain sentences in the operator's language (at most 280 UTF-16 code units after whitespace collapse; recommended target 220). A write replaces it; null clears it.",
    "When work stops, set hold with its kind and one-line reason, plus a reference or until date when relevant. Kind operator moves the task to Waiting for an action only the operator can take, such as answering a published decision form or supplying access or a setting they control. Other kinds keep the task in its work column. Delegatus brings the wait back to the seat when it clears or nobody carries it. Use worker for a free worker slot and resource for machine capacity. Clear or update the hold when work resumes.",
    "Use steps for partial outcomes: each step has a stable id, human text, declared state, and optional pipeline, issue or PR reference; attach hold to an open step when it waits.",
    "`text` and `details` are separate fields: an update carrying only `details` leaves `text` untouched, and the reverse. `text` stays the human title and description; agent context goes in `details`, and null or an empty string clears it.",
    "`refine` writes only the human part, as it always has. `text` and `refine.text` are written in the operator's interface language; another language is stored with a warning.",
    "To change one line of `details`, send `replaceLine`, `removeLine` or `appendLine` instead of the whole field; the answer carries detailsLength and the revision, never the field.",
    "`icon` and `color` set the card's lucide icon and colour; give both to a task you touch that lacks them, picked by the colour and icon rule in create_task's description.",
    renderTaskPriorityRule(),
  ].join(" "),
  create_pipeline: [
    "Create a Delegatus pipeline through the pipeline engine: a stage graph of agent conversations run in one worktree.",
    "Cloud stages resolve an omitted model from the bound role. A role without a concrete model needs an explicit model so provider model fidelity can be checked. A Cloud stage with a source conversation requires a non-empty inputContext.handoffDigest before admission (not-executed on refusal). Codex Cloud failures stop the stage with their reason; a local run requires an explicit runtime override. list_pipelines and get_pipeline expose each attempt's execution with requestedRuntime, executionRuntime and reason; local-after-cloud-failure identifies historical fallbacks.",
    "`taskIds` binds the pipeline to existing board tasks in the same call (#1720): every stage launch reads that list and joins those tasks, and a pipeline created without it is given a placeholder task of its own.",
    "`finishesTask` marks this pipeline as the one that finishes its tasks (#2187): true for every linked task, or a list of ids from taskIds (others are dropped and named in `finishesTaskDropped`). Done waits for completion, any linked PR to merge even with automatic merging off, and every other started pipeline on the task to end. The flag defaults to off. Set it only when this lane's PR delivers the whole task.",
    "Stages are a graph, not a list: each stage names its pass successor with `next` (a stage id, or null to end the chain), and a run stage may name a fail successor with `onFail` ({to, maxRounds?, onExhausted?}). `maxRounds` defaults to 3; more requires an explicit value. What happens when the last review fails is `onExhausted`. advance (default): the fix stage (`to`) takes the last findings. After that fix, a nonterminal gate follows its pass edge. A terminal gate (next:null) completes after the last fix passes. Its findings stay in the lane record. stop-after-fix: after that fix the lane waits for the operator in needs_review. park: stop before the fix. A fail loop from another gate permits a fresh handoff; the round count remains cumulative. `next` defaults to null, so a plan whose stages never set it is a set of disconnected stages, not a chain.",
    "A review is a run stage with role reviewer (read-only by its role) whose onFail names a fix stage, and the fix stage's next is the reviewer while budget remains. The fixer is builder mode=apply-fixes: it fixes every handed finding except latency or long-task findings below the stop rule (less than 2× base and not user-felt), which it records as PR notes; it also fixes every in-spec discovery immediately, adds focused checks, and leaves grading to reviewers. It never returns fail for its own discovery: it fixes it or lists an outside-spec observation under Notes. A self-fail with a new committed head, without blocked:true, proceeds to review with the fixer's findings as notes while budget remains; after the final budget fix, finish the lane and never propose another review in a form, question or successor lane. The seat brings the lane to merge under its project setting, then files retained findings as board tasks. A fail with no new head still parks with its reason. New `review-loop` definitions refuse with STAGE_KIND_RETIRED. Stored legacy definitions remain readable and support explicit conversion preview before start.",
    "Runtime overrides (engine, model, effort, access) belong on the stage; `role` carries only `roleId` and its `params`. access is the repository-mutation policy enforced at settlement. sandbox is the independent tool/network boundary, defaults to full, and never changes the repository policy.",
    "A read-only stage may name repository-relative outputs. It can write those paths, while the controller refuses undeclared worktree changes and agent-created commits and records only the declared outputs.",
    "autoStart:false creates a draft the operator starts from the board; a draft pinned to a commit must also pass `baseRef` (the caller resolves the SHA), and a draft given only `baseBranch` follows that branch: it is stored at the checkout's current origin/<baseBranch> and resolved again at Start.",
    "`publication` omitted publishes when an owner delivery target has a remote and stays local-only when it has none. internal: stages and reviews settle on Delegatus's own attempts, verdicts and exact clean local revisions; nothing is pushed while the pipeline runs. remote-branch: requires a delivery remote, publishes each accepted revision, and fences reviews on the published head. Without baseRef, creation returns provisioning and the controller fetches origin/<baseBranch> time-bounded; with no origin it resolves local <baseBranch>. A failed base read parks with its reason. A pinned baseRef never touches the network. create_pipeline answers delivery.publishes and the stored target; after adding a remote, pipeline_action set-delivery-remote adopts it for a local-only lane.",
    "`src` is the creator's transcript path: a native ~/.claude/projects path is normalized to the shared Claude transcript store when the mirrored file exists there.",
    "An accepted create answers an acknowledgement: `pipelineId`, `state`, `stateDetail`, `cursor`, `taskIds`, `branch`, each stage's `{id, engine, model, effort}`, `stageDigests` and `graphDigest`. It never echoes the spec, prompts or role scaffolds you sent; get_pipeline reads the full record.",
    "An invalid call is answered once with every violated constraint, each naming its field and expected shape.",
    "A refusal that happened before anything was admitted — the pipeline registry lock was never taken — does not consume the `clientRequestId` (#1766): it answers `retryable: true` with `outcome: not-executed` and `nextAction: retry-same-key`, and repeating the identical call under the SAME id runs the create instead of replaying the refusal. Every other refusal keeps its receipt, so a repeat replays it.",
  ].join(" "),
  pipeline_action: "Pause lets the current turn finish and holds the next stage. Set stopNow to true with pause to stop the current turn immediately. " +
    "skip-stage: agents cannot skip a visual-critic gate; retry the critic stage or leave the skip to the operator. An explicit operator skip permits prototype publication with a skipped-critic statement. Read the current action contract before preparing arguments. resolve-decision: clientRequestId is 1–200 UTF-16 code units and answer is 1–12000 UTF-16 code units (recommended answer target 9000). resolve-decision needs expectedStageId, positive expectedAttempt and expectedRevision from get_pipeline. For an interrupted Claude Cloud submission that remains unknown, resolve-decision releases remote custody without starting work: the creator, current project seat or operator supplies answer explaining why proceeding is acceptable, plus the same guards. Then use retry-stage. The orphan may still execute, a cloud retry may duplicate it, and its old result is ignored. To continue locally, override-stage runtime=local followed by retry-stage also releases that custody. The same sequence abandons a Codex Cloud task that already has an id: its result is ignored and attempt N+1 starts on the new runtime. retry-stage and override-stage have different guards; graph edits use expectedStageDigest. Refresh stale guards before a corrected call. Changed arguments use a new key only after proved no-effect refusal. For uncertain execution reuse the same key and arguments or the operation's recovery read. set-delivery-remote adopts a configured Git remote (remote, default origin) for an open owner lane with an empty delivery target. It never redirects an existing target; an in-flight publisher, another owner or a live legacy review flow refuses adoption. A passed-stage publication park resumes for publication on the next tick. Compact acknowledgement by default with ids, revision and changedFields; full:true includes the complete record. revision fingerprints the returned record; guarded graph edits still use stageDigests/graphDigest. Apply a supported action to an existing pipeline. Every accepted action answers pipelineId, state, cursor, closedAt and revision; graph edits or full:true include stageDigests and graphDigest. A close includes `close`; a graph edit includes `graphEdit`. get_pipeline reads the full record with full:true. Close persists immediately; close.status=pending and close.pending list the outstanding teardown, and get_pipeline returns closeReport with final per-host outcomes. Graph edits (add-stage, reorder-stage, set-edge, override-stage) are accepted on a running, paused or parked pipeline and refused once it is completed or closed, since nothing runs them there; remove-stage stays draft-only. An attempt binds its stage's prompt, role, runtime and account when it starts, so edits apply from the next attempt. override-stage with applyNow:true stops the current turn and continues the same attempt, worktree, branch and receipts on the edited runtime. Same engine uses native fork/resume; an engine change uses a bounded handoff. Only engine/model/effort/serviceTier/account may accompany applyNow. Progress is in get_pipeline stageId → runtimeSwitch. set-edge takes {stageId, edge: pass | fail, to, maxRounds?, onExhausted?: advance | stop-after-fix | park}; maxRounds defaults to 3; more requires an explicit value. The last two apply to fail edges only, and a fail edge freezes once traversed. advance (default): the fix stage takes the last findings; after that fix, a nonterminal gate follows its pass edge. A terminal gate (next:null) completes after the last fix passes. Its findings stay in the lane record. stop-after-fix: after that fix the lane waits for the operator in needs_review. park: stop before the fix. add-stage preserves supplied edges and changes no other stage unless after names the pass edge to splice; index controls displayed order only. New review-loop definitions, including add-stage, refuse with STAGE_KIND_RETIRED. Preview and explicitly convert a stored legacy definition before starting it. Pass expectedStageDigest from get_pipeline to refuse a stale write with STAGE_CHANGED: stageDigests[stageId] for override-stage and set-edge, graphDigest for add-stage, remove-stage and reorder-stage. Stages run along pass edges; array order is presentation, and a stage that has started or holds the cursor keeps its place, so add-stage may not insert before it. Every accepted edit is recorded in the pipeline's graphEdits with the calling conversation. A refusal raised before the action was admitted — the pipeline registry lock was never taken — does not consume the clientRequestId (#1766): repeat the identical call under the same id.",
  recorded_check: "Hand off an existing manifest-bound local recorded Codex check once, read its durable receipt, or acknowledge the current retained evidence revision. Handoff accepts a ticket, never a command. Only custody-accepted permits a survival claim across a checkpoint. Without verified custody preserve partial source and evidence, report interrupted or unknown, and await reconciliation. No repeated model waits. Read with receiptId; acknowledge requires its current resultRevision, resultDigest, evidenceDigest and disposition adopt-retained. Caller, attempt, roots, deadline and native owner are verified by the server.",
  stage_report: [
    "Add result for the task timeline; a stage that can finish its lane also supplies taskSummary for its tasks.",
    "Report the completion of the pipeline run stage THIS conversation is running.",
    `Limits in UTF-16 code units: result ${MAX_STAGE_RESULT_CHARS}, summary/blockedReason ${MAX_STAGE_REPORT_SUMMARY_CHARS}, finding text ${MAX_STAGE_FINDING_CHARS - 5} (rendered finding ${MAX_STAGE_FINDING_CHARS}); at most ${MAX_STAGE_REPORT_FINDINGS} findings. Summary, result and finding text also retain raw Unicode-code-point maxima of 2000, 160 and 1995 respectively. Recommended summary target 1500 normalized units. On length refusal, preserve complete findings in retained evidence and shorten the summary; retry the corrected payload with a new key after proved no effect.`,
    "Completion fields: verdict (pass | fail | needs_decision), findings as [{ severity: P0 | P1 | P2 | P3, text }], a short summary, and optional blocked/blockedReason. Set blocked:true only when a fixer cannot proceed (cannot build, cannot run required checks, or a handed finding is impossible within the specification); it requires fail and a non-empty blockedReason. Prose never classifies blocked state.",
    "A successful acknowledgement carries the completion metadata and a bounded severity count; use get_pipeline with pipelineId and stageId to read the stored findings and summary. Pass cannot carry findings. Notes that block nothing go in the summary. A needs_decision puts its question, options and recommendation in the summary and carries no findings: a needs_decision that carries findings on a stage with a fail edge is routed to that stage as a fail.",
    "A fixable defect is fail, however partial your confidence in the call is; needs_decision is for what only the operator can unblock.",
    "The server resolves the calling conversation to its own live attempt, so stageId is needed only when one conversation holds more than one live stage, and a conversation that holds no live attempt is refused.",
    "A retained legacy review-loop stage refuses completion with STAGE_KIND_RETIRED. Convert its definition before starting any new attempt.",
    "Provenance is collected by the server, never taken from you: the answer records pending provenance, then bounded asynchronous checks observe the worktree HEAD, branch pull request and declared outputs. Read get_pipeline with stageId for the settled observation.",
    "The call records your intent. The stage settles when your turn ends, so you may keep working after it; calling again before settlement replaces the report, and a call after it is refused.",
    "This call is the stage's only completion channel: a fenced JSON verdict in the final turn is the fallback, written only when this call returned an error or the tool is absent from the session, and when both exist this call wins.",
    "Every accepted call is recorded on the pipeline with the calling conversation, the attempt and the time.",
    "When the project keeps learned rules, the first accepted report of a stage that is not a review carries lessonRequest: answer it with leave_lesson before the turn ends.",
  ].join(" "),
  curate_rules: "Only the machine's live scheduled curator conversation may call. read lists this pass's scopes, operator decision evidence, import batch and any one-time machine budgetSweep candidate counts. Read scope decisions and follow its cursor. adoptDecision uses an evidence id in the pass, optional literal quote, target, rule, why and note. Order with decision:<evidence-id>. The server sets the author. Scope imports reads up to 40 candidate parts / 64 KB, with every occurrence; adopt/drop/defer account for that entire batch. adopt orders use adopt:<candidate>:<index>. Ordinary scope reads page its active rules, versions, budget archives, unexplained sweep archives, recent departures, role scaffold, role attempts and other-project evidence within 24 KB (follow cursor). apply accounts for every active rule of the named scopes at their read revisions, orders survivors best first, and can rewrite, merge, move, split, archive active rules with reasons or restore. temporary [{id, until, covers, note}] gives a rule an end date; the standing rules it covers stay active and are delivered again after it. merge takes situations [{id, text}] when the rules hold in different situations: for into and every source, the exact words of the merged rule that state its condition; restoring one source then undoes that merge as a whole. link [{ids, note}] joins two rules for two situations. conflict [{ids, note}] records a pair you could not decide and leaves both active. For two operator rules, or an operator rule that another level needs, add statement and evidence to put the choice on the project seat's agenda; for two operator rules of one scope add stricter with the id that holds alone until the operator answers. A rule leaves as contradicted only against one of its own scope, authority and end, and an operator rule only against a newer operator word. An operator rule is never moved or reworded: a merge with it stays in its scope and uses the text of the operator's newest rule. For a sweepCandidate staying archived, use reviewArchive with the same fields as archive. Leave other unchanged archives alone. layer [{id, layer, parent?}] places a surviving rule among the layers and needs no note: principle (one sentence of at most 200 code points, only in role:*:<role> or machine, always delivered up to 3 000 code points), practice or specific. parent is the id of an active principle that every reader of the rule also reads; leaving it out clears it. Split, adopt and decision placeholders are accepted. A scope read lists the principles in wider scopes; the inventory counts unlayered rules. Every other change needs a note: 1–1000 UTF-16 code units after schema trimming, recommended target 750. Rule/why bounds count normalized Unicode code points, 20–300/1–160. Role moves up to project or machine require why every role there acts on it. Split placeholders: split:<source-id>:1 for the second part and so on; the first keeps its id. Read always returns a fresh authorized observation. A committed apply returns its operation identity, revisions, placeholders, counts and maintenance status; exact-key replay returns that historical disposition. Changed arguments conflict. Pending maintenance grants no publication permission. For new work after CURATE_STALE, read again. An authority refusal can withhold a committed result. problem [{id, statement, evidence, note}] transfers a concrete defect or mismatch to its original project seat agenda and archives it reversibly. The seat decides whether to propose a task or issue and asks the operator; create none yourself. Writes stay local. Operator-kept rules remain whole and active. Earlier texts and pass history are immutable and reversible from the learned-rules window.",
  leave_lesson: [
    "If the answer is store_busy with details.nextAction set to retry-same-key, repeat the call with the same clientRequestId and identical arguments.",
    "When an operator corrects a result or reveals a misunderstood task, call in that same turn with correction:true and lesson, naming the misread in why and the preventing practice in rule at the narrowest true level. This includes seat-relayed corrections. Any recorded stage conversation, including a clean or review role, may leave corrections before stage_report or after settlement; each call is independent of the closing request. A registered role conversation outside a pipeline may also leave corrections, using its server-attributed role and project. Correction calls carry no usage measurements. New work alone needs no correction lesson.",
    "Rule: 20–300 normalized Unicode code points; why/none: 1–160. Rule and why each need at least 16 letters or digits after NFKC matching normalization (this counter does not rewrite stored Unicode spelling). Recommended rule/why targets: 240/120; hard maxima: 300/160. Whitespace is trimmed and collapsed. Omit unused role; null is invalid. A length refusal names the field and actual length: rewrite without losing provenance, then submit the corrected payload with a new key after the no-effect refusal.",
    "A closing answer may name up to five delivered ids per field. Use applied for checks that changed your action, misled for bad or stale guidance, and repeated for a known error that recurred despite a relevant check. Never infer use from delivery. An id may appear in only one field. These measurements are optional and may accompany none, lesson, rewrite or problem.",
    "A project's designated orchestrator seat may also call unasked, with lesson or rewrite, for a practice that can come back; a defect goes to a board task (create_task). While Delegatus memory is on, the operator's own root conversation may call unasked too, with lesson at scope project or machine or with rewrite of a rule it reads or a Legatus rule adopted from an operator form in this project. A seat may amend protected guidance only in its own project with operatorQuote from one delivered message by the installation owner. This permission excludes machine and cross-project rules. When left returns operatorReply, show its before, after, quote and any until date in your next private reply to the requesting operator only. The server records the message with the new wording and the operator can revert it from the learned-rules window. Write no names of people, accounts, emails, tokens, ids or absolute paths.",
    "Answer the lesson request after stage_report exactly once with rewrite {id, rule, why}, lesson {scope, role?, rule, why}, problem {statement, evidence}, or none. On any round, including a fix, use none when the existing check was adequate, skipped or missing from an earlier delivery. Give one reason.",
    "Compare existing guidance first. Give the trigger, action and result to verify. Keep task evidence in why. A new lesson must change what this role does on a different task and use the narrowest true level: own-role work here; every role in this project; or every role in every project on this machine. The curator alone widens role rules across projects and rewrites them there. Leave revisions to those rules as project-local role lessons.",
    "Every saved lesson answers with closest: the nearest rules in force at the same scope, each with the date of its original word, and operator:true where the operator's own word stands behind it. Compare them with what you saved. When yours says the opposite about the same situation, name the older one: call again with replace {id, replaces}, or give lesson.replaces at once when you already know it. When both hold in different situations, leave both. A lesson without this link removes nothing. An operator's rule is replaced only by the operator's own word: in the operator's own conversation, or by a project seat with operatorQuote. For a temporary instruction give lesson.until; the older rule returns after it.",
    "Rewrite an active rule this stage reads, keeping its id and level and a reversible version. A lesson is active immediately. Task narration belongs only in the stage report: a fixed identifier check refuses it and stores nothing.",
    "Report a concrete project defect, inconsistency or documentation/specification mismatch with problem and evidence. It goes to the project's designated seat as a wake item; the seat decides whether to propose a task or issue and asks the operator. Agents create none from this answer. A statement of what is broken goes to problem; a way that works may name the script or file it uses. Machine rules must hold across projects.",
    "The server resolves the conversation's attempt. Clean roles and review gates leave only correction lessons. Every accepted closing answer consumes the request; refusals leave it open. Why stays on the record and out of startup instructions. Privacy detectors give hints; they do not refuse lessons.",
  ].join(" "),
  link_task_to_pipeline: "Compact acknowledgement by default with ids, revision and changedFields; full:true includes the complete record. Attach a board task to a conversation owned by a pipeline. A refusal raised before the link was admitted — the task store lock was never taken — does not consume the clientRequestId (#1766): repeat the identical call under the same id.",
  list_conversations: "List scanned Delegatus conversations with durable ids and transcript paths, compact titles by default, within a 12 KB answer budget. project/query filters run server-side. Follow nextCursor as cursor for the next page. partial:true means a query ran out of time and nextCursor continues it, even from an empty page. compact:false retains full titles; get_conversation reads a full conversation.",
  search_transcripts: "Search indexed user and assistant message bodies across engines and accounts. Ask it \"has this been solved before?\", using several phrasings, project-scoped then unscoped. Default relevance ranks conversations by query coverage and returns six conversations with up to three linked fragments each. Check matched, missing and interpretedAs. A unit ending in ~ matched loosely, by a compound term's parts near each other or by an identifier prefix: its fragment decides whether the hit is on topic. Copies fold into alsoIn. Open a hit with conversation_messages at transcriptPath and timestamp as since. order: newest returns matching messages newest first, requiring every query unit. byteOffset and lineNumber pin the exact line. Pass nextCursor unchanged to continue the snapshot. project accepts a key, repository name or path; an unrecognised value searches everywhere and projectScope says so. Queries read only the index, never transcript files.",
  backfill_worktree_projects: "Read-only diagnostic for the automatic worktree project recovery that runs at Viewer startup and after full catalog rescans. dryRun defaults to true and writes nothing, including no MCP receipt. dryRun:false is refused. Optional project narrows the target repository. Reports corroborated folded candidates and leftAlone entries with reasons.",
  search_memory: "Search Claude and Codex memories, global instructions, single-fact skills and active learned role rules. Role rules use their exact r_ ids and are read live from the role-memory store. Supply query with optional project and kind: a question or a few words. Hits rank by how many query words they hold and how rare those are; match is exact, strong or weak, with matched and missing words. Bounded to 16 KB. Omit project for cross-project search. Supply a hit id in a second call to open its bounded body and record an opened outcome. Background information may be stale; verify the source before relying on it. The engines remain the only writers of their memory stores.",
  get_conversation: "Read a conversation summary and its recent messages and tools, newest kept within an answer budget: each record keeps its first maxChars characters with truncated:true when cut, and omitted counts the older records left out. full:true returns complete records and tail lines. With tailLines, conversationId or selectedContext uses the bounded identity path, while transcriptPath uses the validated pinned reader; both return a bounded raw tail without a corpus scan. For normalized, filtered, paged messages use conversation_messages.",
  conversation_deliverability: "Read whether one conversation currently has a deliverable host from the durable registry record. An accepted resume stays synchronizing until the current generation records a claimed process; reclaimed, orphaned (the engine runs but its recorded owner process is gone), synchronizing, superseded, and unknown are distinct conditions. `queue` lists accepted sends that are not settled; a deliverable host can still have sends waiting behind an unclaimed `headOperationId`.",
  conversation_messages: "Read one conversation newest-first as engine-normalized records; Claude and Codex return the same shape, while hook attachments and usage envelopes are omitted. Identity accepts conversationId, transcriptPath, or selectedContext and resolves through the same bounded paths as get_conversation. kinds is a non-empty subset of message | reasoning | tool_call | tool_result | trace (default message). roles is a non-empty subset of user | assistant | system | tool (default all). since is an inclusive ISO timestamp lower bound. limit clamps to 1..200 (default 20); maxChars clamps to 1..16000 (default 4000), and truncated marks cut text after secret redaction. Records are newest-first. Pass the opaque cursor unchanged with an omitted or fresh clientRequestId for each next-older page while hasMore is true; cursors are bound to the transcript and filters. A normal empty page returns records: []. File work is bounded by the page, so a 100 MB rollout is never parsed in full.",
  deploy_exact_sha: "Deploy the serving Delegatus application by commit SHA or unique prefix of at least 7 characters on the tracked branch. Never a branch name. Its server-attributed designated seat can deploy. A deployer launched by the seat or by the operator’s session can deploy its approved SHA while its launch and grant are active. Idempotent by clientRequestId; deployments serialize at admission. Green means the tracked branch's required checks passed on the requested SHA. A not-green refusal gives outcome:not-executed, the green state and check names; retry the same key once green. A permanently closed key gives outcome:not-executed and nextAction:new-request-permitted. Checkout admission has a ten-second work budget plus admission-lock settlement, and waits up to one second for a transient holder at each custody observation. Busy names a live deployment, retention, update or pending restart, without a finished deployment id; it is not executed and the same key can be retried after its holder settles. A control timeout gets a separate five-second admission reconciliation budget: accepted names the deployment id; a fenced absence gives not-executed. If the reconciliation source itself is unavailable, preserve the original key for recovery. A matching SHA already deploying joins that deployment; a different SHA stays busy. An accepted seat deploy records wakeOnSettle:true. End the turn and the next wake reports the terminal phase and paused lanes. A deployer receives wakeOnSettle:false and polls deployment_status.",
  get_pipeline: "Read one pipeline by durable id, with stageDigests and graphDigest for a guarded graph edit. Use full:true for delivery ownership, closeReport, work links and retained bodies. Compact by default; full:true or compact:false returns the whole record, prompts, role scaffolds and attempt transcripts included. `stageId` narrows the answer to that stage and one attempt (the latest by default, or `attempt`): its verdict, findings, reported summary, conversation and error, with no prompts or transcripts. A cloud stage also answers cloudLimit, the observation limit in minutes its next attempt takes, and a held cloud task answers remoteTurn: limitAt, when its observation ends, and limitMinutes, the limit in force. `compact: true` answers the list_pipelines compact row plus the digests.",
  board_snapshot: "Read a bounded, redacted snapshot of the Delegatus board, durable placement, and the selected project's hidden conversation count.",
  list_pipelines: "Accepts a project key, display name or repository folder in any letter case; omission uses the caller's existing board scope. List durable pipelines newest-created first, compact by default, with cursor pagination and a 24 KB page budget. Follow nextCursor with the same filters. full:true reads complete records; compact:false restores the previous bounded board cards: id, task, project, branch/worktree, state and stateDetail, cursor stage, task links, and a per-stage summary (role, engine, attempt count, latest attempt's state and verdict). Deliberately carries no bodies — the spec, stage prompts, role scaffolds and every attempt's input/output transcript are read with get_pipeline, which still returns the whole record. hasSpec tells you a spec exists; long free text is truncated. `state: \"open\"` selects every state a lane can still move from (everything but completed and closed). `compact: true` shrinks each row to id, the title's first line, state, cursor, a clamped stateDetail and per stage its id and latest attempt {n, state, verdict}; get_pipeline with `stageId` then reads one stage's conclusion.",
  conversation_action: "Control or archive Delegatus conversations. speed applies serviceTier in place without cutting a turn; stage conversations use the stage runtime switch. interrupt, kill, resume, compact and permission accept one conversation by id, transcript path, or selected-card reference. An interrupt answers once its receipt settles, usually within seconds: `interrupted` stopped the running turn, including a running tool call, and `failed` carries its reason (`no-running-turn` when the host was idle); `settled: false` means read message_receipt with its operationId. Messages queued for that conversation then start its next turn. A host's tool permission requests are answered with permission and decision allow (once) or deny, optionally naming requestId, and its native question or plan with answer, requestId (the question's reason id) and answers, text, or approve. archive and unarchive also accept up to 100 targets; they update the existing board hidden placement without requiring a live host or readable transcript. Each archive or unarchive target expands to every registered generation path while preserving an exact transcriptPath and a spawn:<launchId> placeholder. Each per-target outcome lists the paths actually written by this call; already-archived means the full expanded set was already hidden. Archive execution requires the operator root or a designated orchestrator seat and retains conversation_action's existing cross-project reach.",
  operator_snapshot: "Read the bounded, secret-redacted Delegatus state currently visible to the operator.",
  list_tasks: "Accepts a project key, display name or repository folder in any letter case; omission uses the caller's existing board scope. List durable board tasks, newest updatedAt first, compact by default: id, project, status, first line of text, updatedAt, revision, pipelineIds, assignmentCount, detailsLength. Filter by status set, openOnly, updatedSince, ids, query and placement. Pages stop at the row limit or 24 KB (one explicit full record can exceed it). Follow nextCursor with the same filters, including after an empty page with a continuation. Partial answers name deferred fields in omissions. full:true reads complete records; compact:false restores the previous truncated-details projection. get_task reads one complete record; never write a truncated value back.",
  get_task: "Read one durable board task, including the whole agent-facing `details`.",
  close_deployment_work: "Close one owed or given_up row in a settled checkout deployment with a reason. Copy deploymentId and rowId from deployment_status. Only the Delegatus project seat or operator session may close a row. A live or unverified captured process blocks closure. This changes only the record.",
  deployment_status: "Read Delegatus deployment or runtime operation status, or list recent deployments, newest first. `compact: true` answers each deployment as {deploymentId, phase, sha, terminal, startedAt, finishedAt, error}; without it, the full record. `kind: host-retirement` with project lets its designated seat and Delegatus-spawned workers read their own project. The server attributes your session; workers resolve their own spawn receipt automatically. Optional callerLaunchId selects an explicit receipt belonging to your session; a designated seat needs no receipt. This reads the latest durable sweep report, capped at 100 records and 100 examined subjects per page, at most 20 pages. Pass cursor unchanged with a fresh clientRequestId while hasMore. A changed report requires restarting pagination. Historical operation/PID identity and current ownership remain explicitly unknown where the authority does not record them; current registry identity is separate. `refusedByFlag` counts, across the whole sweep and every project, the flags behind each no-active-flags refusal, and a refused item names its own `flags`. No sweep or process control is triggered. Earlier individual refusals are not retained, so an absent target never proves completion.",
  resources: "Read system memory, session count/memory totals and Delegatus's own processes. full:true or compact:false includes complete session rows. freshness reports requestedAt, the system block's capturedAt and ageMs, the session table's sessionsCapturedAt, sessionsAgeMs and sessionsStale, the cache source, and refreshSucceeded (fresh:true only). A process with no observation yet answers within a second: freshness.pending is true with reason \"collecting\", the system block is current and the session table is empty until a later call; fresh:true waits for the collection instead. When the session collector failed, the rows come from an earlier capture: sessionsStale is true and every row carries stale:true with its capturedAt, so read them as history of what ran then. viewer lists the web server, runtime host and workers with their memory; it is not actionable, since nothing in it is an agent to kill. thermal holds this machine's thermal stop policy (sample, rolling-average, throttle and load1 stops, the critical temperature they derive from and the per-machine override) with one current reading; quote these numbers rather than your own. Launched agents delegate this read to the Viewer, over either transport. A legacy stdio client without a launch capability measures locally and returns viewer:null with viewerUnavailable \"not-the-viewer\".",
  conversation_migration: "Select an explicit account for a structured conversation, automatically reseat by quota, retry, roll back or cancel a migration, withdraw an unclaimed account switch, or send messages a failed switch held on the current account. Explicit selection uses the browser account picker's semantics and never substitutes another account.",
  agent_fleet: "Read the fleet summary first for counts by engine, model, effort and account, pipeline/seat/other placement, stalled and limit-wait counts, and account session/weekly use. Counts are [live, running]; default summary stays under 2 KB with folding. detail:true or an engine/model/effort/account/state/pipelineId/conversationId filter adds per-agent rows, cached memory where available, and a 24 KB page with nextCursor. No transcript bodies or paths. Account/model/effort come from durable host, generation and launch records; absent accounts are unknown. A seat, deputy or worker sees its own project; operator root sees all; unidentified callers must name project. Name accounts as account A / account B in public bridge reports. Some counts may be partial: read coverage.",
  agent_activity: "Use agent_fleet first for compact fleet counts and account usage. Read agent liveness, compact by default. liveOnly:true excludes gone lifecycles and dead hosts after verification; excludedGoneCount says how many were removed from the bounded observation. includeGone:true includes them. Recent unproven launches and verified live hosts remain visible; expired unproven launches are excluded. Compact answers stay within 24 KB; follow nextCursor with the same options for rows deferred by the byte budget. compact:false or full:true returns the full evidence: last transcript record, turn state, host state, provider-throttle retry time, and confirmed stalls. An unanswered Claude API request reports reason claude_api_request_stalled and apiRequestAt after the stall interval. `compact: true` answers each conversation as {conversationId, title, turnState, lifecycle, silentForMs, stalledForMs, pipeline}, plus reason and permission {tool, command, reason, since} for an unanswered tool permission (reason permission_request), or question {tool, toolUseId, questions, since} for an unanswered native question (reason question); answer it with conversation_action answer using toolUseId as requestId. Compact answers drop the transcript paths, host detail and the selection and timing reports. Every answer returns within a second and names what it could not confirm. catalog:\"pending\" means this process holds no completed conversation catalog yet: the rows are the hosts the registry names, and a later call lists the rest. catalog:\"stale\" means the rows come from an earlier catalog while a newer one is read; call again for conversations started since. evidence:\"pending\" with unverifiedCount means that many rows are projected without their transcript tail (evidenceSource \"projection\" in the full answer), and undescribedHostCount (undescribedTargetCount for a transcript the call named) counts those with no row yet; a later call returns them verified.",
  lifecycle_events: "Query the durable lifecycle event journal by lineage and cursor, or poll a bounded relay digest of what changed since the last one.",
  request_attention: [
    "Ask the operator to look at a typed target. The request is raised as a notice they may press: a caption on the desktop, the notices sheet on a phone. It never moves or scrolls their view, in their own project or any other. The answer comes at once with delivered:\"notice\", viewMoved:false and handoff:null, so never tell them they are looking at the target; put what matters in your words. Execution is gated on server-derived authority: only the operator's root/gateway session or the target project's designated orchestrator seat may raise one; workers and unidentified callers are refused (ATTENTION_NOT_PERMITTED) with nothing recorded. With no visible Viewer open the call is refused with NO_ACTIVE_VIEW and nothing is recorded. Durably attributed to the calling session and idempotent by clientRequestId across restarts.",
    `Targets are typed and discriminated by \`kind\`, one shape per kind: ${FOCUS_TARGET_SHAPES.map((shape) => `${shape.kind} — ${shape.example}`).join("; ")}.`,
    "A conversation target takes either its durable conversationId (resolved server-side to that conversation's current transcript, and the form to prefer because it survives resume and migration) or that transcript's path.",
    "A draft target also needs the top-level project argument; region and point accept intent \"show\" only. A rejected target names the kind it read and the fields that kind expects.",
  ].join(" "),
  set_form_deadline: "For the current Legatus seat only. Set or move the answer deadline of a waiting local form Legatus can settle: questions only, exactly one recommended option per question, no native association and no question that needs the operator's own answer, while the installation's Legatus switch is on. at is an ISO 8601 instant between 5 minutes and 7 days from now; basis says in 1–300 characters why this deadline. At the deadline Legatus takes the recommended answers under its own name, unless the operator answered first. A timer the operator cancelled is refused until the operator restores it. The operator can add 30 minutes, cancel and restore.",
  record_operator_decision: "Record a decision the operator gave in chat, in the turn they give it. For the current Legatus seat and designated project seats only. Form answers are recorded by themselves. Send the question, the decision and an exact quote; Delegatus finds the operator's message that holds the quote among the recent messages of the conversation, and answers decisionId, its question and message {conversationId, messageRef, at}. Only words the operator typed count. A paraphrase, an agent's message, text Delegatus put into the operator's message (bridge reports, task titles and texts, the frame of a Telegram reply), a quote or code block, and five or more words in a row that an agent wrote earlier in the conversation are refused with what to send instead. Delegatus cannot recognise text pasted without marks from anywhere else: quote it only when the operator adopts it. The same message and question again is a replay (recorded: already-recorded); a different decision or comment for them is added as a revision and the earlier one stays. Under another question nothing is recorded while the message holds decisions: the refusal message_holds_decisions lists them. Leave it when your decision is there as it stands, repeat the listed question word for word to change that decision or its comment, or name the listed ids in separateFrom to record one more. When the operator changes their mind in a later message, record that message with replaces. A decision that holds beyond this turn is an order: send order with its scope and term. The reply lists under related the orders in force and the lines of the standing note on the same subject; call again with ends for those the operator's words end, and they end in one write. What you do not name stays in force. holdsOn marks an order that reaches further or holds longer than the new one, or the operator's own when a member gave the new one: it stays, and where a member's order conflicts with the operator's, the operator's applies. Seats get the whole list at every start, so it holds 6000 characters: a write above that records nothing and answers orders_full with the list; join orders into this one or end some, then call again.",
  publish_prototype_review: "Trimmed question text: 1–300 Unicode code points, recommended target 240; option label: 1–120, recommended target 90. Hard maxima remain 300/120. Preserve complete decision scope and option identity. Other text bounds in Unicode code points: clientRequestId 1–160, title 1–120 trimmed, variant name 1–60 trimmed, variant description 1–300 trimmed, caption 0–200, path 1–4096. Byte bounds: image 4194304, video 67108864, image set 50331648, total set 201326592; retained store 2147483648, at most 200 rounds, and task history at most 30 rounds/1048576 metadata bytes. For issue-report approval pass issueReport from show and issueReportRecommend, omitting title, taskId, questions and variants. questions (3–7 on a task, 1–7 without one): {id, text, options: 2–6 {label, recommended?} with exactly one recommended, multiple?, other?}; a review may carry questions without variants. Publish a prototype review on a TASK. Variants require a lane visual-critic pass, an eligible passed fix after its last fail, or an explicit operator skip recorded on the critic attempt. Operator skips publish with a skipped-critic statement; agents cannot skip this gate and must retry the critic stage or leave the skip to the operator; use prototype → critic → proto-fix (2 rounds) → publish, whose publish stage calls this tool. A refusal names the missing evidence; retry after it is resolved with a new clientRequestId. In a pipeline omit taskId: the server binds your stage to its pipeline's task. Outside a pipeline supply taskId in your own project. A seat may omit taskId: the form (questions required) then lives in its conversation and the «Рішення» column. Short form: title, dir, variants [{number:1..9,name,description}]; immediate files use variant-N or vN, viewport width, en/uk and caption in their filenames. Matching -original and -changed suffixes form before/after pairs. Full form: variants with frames [{path,originalPath?,caption,width?,lang?}] and videos [{path,caption}]. Every variant needs a short name, one or two lines about its character and differences, and media. Delegatus copies PNG/JPEG/WebP and MP4/WebM to local state. The paired owner also receives a rich Telegram carousel with up to 50 image previews; a definite Telegram limit refusal uses a smaller preview and a link to the full review. Failed or unconfirmed posts carry telegramPost state and a reason on the review and in the seat wake. Bounds: 9 variants, 240 files including originals, 4 MiB/image, 64 MiB/video, 48 MiB images and 192 MiB total. Read roots match the image viewer: home/worktrees, stage scratch and evidence roots (the durable evidence folder and legacy /var/tmp); unreadable sources refuse the whole review with a copy instruction. Same clientRequestId replays the original publication. The operator opens the task review, chooses one variant or a combination and comments; read_prototype_review returns the saved decision and history.",
  resend_prototype_review_telegram: "Resend a saved round to the paired owner as a rich Telegram carousel by reviewId. Resends are limited to the caller’s project. The same clientRequestId sends once; a new key intentionally sends another copy. The answer includes durable telegramPost state and a reason code on failure or uncertainty. This does not choose a variant or send the operator’s answer to the seat.",
  /* Quoted: a bare key ending in "secret" before a string reads as a credential line to the privacy gate. */
  "request_secret": "Ask the operator for a secret (a password, token or key) that Delegatus writes to a file for you; you never see the value. Never ask for a secret in chat. Only this project's orchestrator and the agents it launched may ask. The operator types the value in Delegatus (Decisions, desktop and phone) and sees who asks, the purpose and the exact destination. destination: {kind:\"file\", path, replace?, trailingNewline?} writes a file holding the value (and by default one newline), or {kind:\"env\", path, key} adds or replaces one KEY=value line in a .env file. Use an absolute path (~/ expands) inside a registered folder of the calling project or an operator-allowed folder, for example /workspace/project/.env.local if /workspace/project is an allowed root. The parent directory must exist. In a Git worktree the file must be untracked and ignored. The file ends at mode 600. format: line (default, one line of text) or token (printable ASCII, no spaces); minLength optional; expiresInMinutes 5–10080, default 1440. The answer is pending with the resolved destination; when the request is saved, declined or expires you get one message with the destination and the value's length, and read_secret_request reads its state. cancelRequestId with clientRequestId alone withdraws your own pending request. Do not print, copy or commit the written file.",
  read_secret_request: "Read secret requests: requestId reads one, otherwise your own requests newest first (state filter, limit 1–20). The project's orchestrator reads every request of its project. Answers carry the state, destination, purpose, times and, once saved, the value's length; never the value. A pending request past its expiry is recorded as expired by the read.",
  read_prototype_review: "Rounds carry questions; decision.answers holds option indexes per question id. Local decisions expose decision.decidedBy.kind (operator, member, agent, or legatus). decision.skipped:true means the author took the recommendations. An answer's skipped:true (no options) means the author set that question aside as already decided or no longer relevant; do not ask it again. Read a task's prototype reviews, newest waiting round, chosen variant numbers, exact comment, time and delivery state. Only the newest round can wait; an undecided round a later decision retired stays in the history with supersededBy naming that decided round. Pipeline callers may omit taskId; a seat that omits it reads its own taskless questions; other callers supply it. The current Legatus seat can pass the full reviewId alone to read one form in its reach, or a taskless form it published itself. Read the full form before deciding. Media URLs are installation-local and absent where copies are unavailable. This tool makes no choice and sends no message.",
  legatus_decide: "The current Legatus seat can answer a waiting local seat form when the installation's Legatus decision setting is enabled. Read ordinary forms with read_prototype_review using the full reviewId from the wake. Pass the same reviewId with skip:true to take every recommendation, or answers with one entry per question and zero-based option indexes. Consult role memory for the project and optionally cite one ruleId you received or opened. For a Delegatus issue-report form, review the exact preview and explicitly select the first option to approve. The operator must have enabled the separate issue-report policy. Leave hinted reports for the operator. The saved answer is authored by Legatus and delivered through the usual seat decision path. Native associations, secret requests, variant reviews and previously settled forms are ineligible.",
  dismiss_attention: [
    'Use target {kind:"unconfirmed-delivery",conversationId} to read the current unconfirmed message list. Add an operationId from that list to acknowledge that one row. The installation owner or the recipient seat (including Legatus) may do this. Acknowledgement records the caller and time, clears the row from the alarm count and keeps its delivery outcome. Supply a clientRequestId on either form. This target takes no undo, reason, escalate or separate acknowledge argument.',
    'For a decided round whose answer was carried out another way, pass a prototype target and acknowledge:{evidence:"What was carried out and its durable proof"}. Only its project seat or operator may acknowledge. Stores evidence (1–2000 characters), server attribution and time; settles delivery as acknowledged without sending anything. The task may then complete, its delivery attention clears and its wake signal stops. Undecided, successfully sent and pending deliveries refuse. Same evidence replays; different evidence conflicts. Cannot combine with undo, reason or escalate. Read read_prototype_review for the retained evidence. This acknowledgement is available through MCP.',
    "Omit target to read exactly this project's Waiting-for-you panel, with each row's clear target and server evidence as hints. project defaults to your seat or maintenance run; the operator names one. Compact by default: 40 rows, 24 KB, nextCursor for more; kinds selects sources before reading; count is the open forms waiting on the operator and rowCount every matching row. Reads use a 3.5-second gathering budget within the caller's deadline. partial:true names omissions, and countIsLowerBound means missing sources may add rows. Full evidence is available. Use a fresh clientRequestId for each observation.",
    "With target, clear one conversation reason, parked lane, report question or waiting prototype round, including taskless forms and saved answers whose delivery needs attention; task targets include the waiting round. Only the operator's root/gateway session and this project's designated seat may clear. Its maintainer may read and cannot clear; workers and unidentified callers are refused. Update decisions stay answer-only.",
    'Targets: {kind:"conversation",conversationId|path,reasonId}, {kind:"pipeline",pipelineId,laneMovedAt}, {kind:"report",seq}, {kind:"prototype",taskId,reviewId} (taskId:null for a seat form), {kind:"task",taskId}. Optional reason is one line up to 200 characters, retained beside server attribution in the read\'s cleared list. undo:true restores the mark. New reasons and rounds ask again. Dismissal resolves a report question in its log and leaves prototype choices open. pipeline_action dismiss/undismiss is the same lane write.',
    "A worker's ask, question, plan, memory kill or permission request and a parked lane in a project with a seat wait on that seat first and are off the operator's list; your wakes name them. Answer each where it asked (send_message to the conversation, conversation_action answer or permission, pipeline_action resolve-decision or accept-head). Only when the operator alone can decide, ask them in a decision form (publish_prototype_review with questions, in their language), then pass escalate {reviewId} with a conversation target and its reasonId, or a pipeline target: the form's row stands for the wait until they answer, and their answer comes to you to carry back. undo:true withdraws it.",
  ].join(" "),
  bridge_report: [
    "If the answer is store_busy with details.nextAction set to retry-same-key, repeat the call with the same clientRequestId and identical arguments.",
    "The complete summary, headings and items joined by newlines must fit 8192 UTF-8 bytes (recommended target 6000). The displayed and Telegram copies omit over-limit items; only the complete voice copy retains them, with a warning. Preserve every owed decision in the displayed copy. On report_too_large, shorten whole items or split into complete reports with distinct keys after the no-effect refusal.",
    "Append one report to the durable bridge log: the report log beside the orchestrator chat, the voice relay, and, for the designated orchestrator of a project that set one, the project's Telegram chat, posted by Delegatus from the same report. Callable from any session; the origin is labeled server-side and a non-orchestrator report is visibly attributed to its own session. While the project's Bridge reports setting is off, nothing is stored and the answer says so (recorded:false, bridgeReports:false).",
    "Pass `summary` (one line, display limit 120 UTF-16 code units: what is now true, or the ask on blocked and question) and `sections` of short items: prod (on production), merged (merged, goes out with the next deploy), inProgress, queued (what comes next), decision (what the operator must answer or do). Each item is one or two plain sentences with a display limit of 200 UTF-16 code units; an item over 200 is omitted whole from the stored display body and Telegram, retained only in the complete voice copy, with a warning. Supply at most three decisions, each at most 200 units: further decisions appear only as a count in the displayed and Telegram copies. Name work by its title and #PR, a deploy by its 8-character sha, and no URLs. Delegatus renders the header, local time, emoji and, on a deploy report, task changes since the previous deploy; it shortens summaries and cuts whole items to fit the display budget. `body` is the older free-text form.",
    "Write it in the operator's interface language (operatorLocale in get_orchestrator; each wake names it). A report may be read in a public group: never local paths, hosts, ports, domains, URLs, IPs, emails, account names or ids, usage limits or plans, people's names, other projects, quotes, secrets, or card, conversation and deployment ids. An item carrying one is dropped with a warning, and a report with nothing left is refused (report_empty_after_scrub) and stays owed.",
    "Use the key the seat tick's wake gives. `covers` lists further keys this report speaks for; `coversOwed: true` settles every outcome the tick owed whose wake reached you before this report. `outcome` (incident or publication) marks the orchestrator's report of a handled incident or an outside publication, which waits in the operator's panel until acknowledged; from any other session it is ignored with a warning. The answer carries `warnings` (language, private information, shape) and `destinations`; the same key again is a replay that stores nothing and re-sends only a Telegram copy whose send failed, and only while the project still reports to that chat.",
  ].join(" "),
  bridge_directive: "Relay the user's intent to the designated manager. The recipient and the delivery id are derived server-side, so a retry of the same root turn is one instruction, never two.",
  get_orchestrator: "Read a project's designated orchestrator: designation, health and activity, model and prompt version, transcript size, message/tool/compaction counts, context usage against its model's configured window (clearly labelled when estimated), predecessor lineage, and a bounded rotation recommendation — STRONGLY_RECOMMEND_ROTATION once usage reaches the configured threshold. Compact by default: the seat record without its mandate and role table, and counts for intentHistory and lineage; full:true returns them whole. Words only: it never rotates, creates, or interrupts anything itself.",
  create_orchestrator: "Create a project's orchestrator or adopt one eligible registered conversation: designate it as the project's selected orchestrator and deliver the approved versioned mandate (editable). Idempotent by clientRequestId.",
  start_project: "From the current designated orchestrator, start an explicitly new or existing local project and convey its initial task. Returns a durable operation ID and observed progress. Use the identical clientRequestId and inputs with recoveryOnly to look up that operation.",
  send_message_to_orchestrator: [
    "Legatus sends a message to a local project seat as an agenda item for its next wake. Set urgent to send directly. A busy seat receives it at its next turn boundary. Messages over 1200 UTF-16 units or 1400 JSON-encoded units arrive as a preview with a full text file path. To reach a seat on another machine, Legatus asks the shared project's local seat to relay.",
    "A designated orchestrator seat may relay to another project's designated seat, or to Legatus on this machine with project \"legatus\" in any letter case. That name always resolves to the currently designated Legatus conversation and is refused with legatus_not_designated when there is none. The recipient sees the sending project and agent authorship, never operator authority. A live owner-tier relay verified by the paired service may also hand the owner's request to a designated seat with operator authority; the server quotes the original owner request and retains agent authorship. A resolved Telegram report reply includes the stored report and is bound to its project and source seat; forward the approval verbatim. Ask one short question for an unresolved ambiguous approval before creating work. Other workers, non-owner relays, pipeline stages, deputies and unidentified callers are refused. If a handoff fails, carry on with your available tools or explain the failure and the owner's concrete next action. Owner relay board tasks default to assigned so the seat tick can wake on unstarted-task; report the task and project, checking that a seat and its tick are enabled. Seat relays must omit Delegatus authority markers and bridge trailers; a seat cannot create a missing recipient. The operator's voice gateway keeps its existing path.",
    "Only a live owner-tier relay may omit project. The Viewer uses the project configured for the relay target and requires its designated seat. For explicit cross-project requests or report replies, pass the intended project. When the project cannot be resolved, ask the owner which project should receive the request.",
    "For a shared project, its designated seat can pass machine as a linked machine label, installation id or prefix from get_orchestrator.linkedSeats. The link ends at the remote project seat. A seatmsg_ receipt in state accepted confirms remote admission for delivery to that seat. The receiver treats quoted Legatus decisions as foreign and labels missing source evidence as unverified. To reach Legatus, " + LEGATUS_ROUTE + ". A linked Legatus target is refused with linked_legatus_unreachable.",
    "Both installations must support seat messages. The link can refuse with project_not_linked, link_revoked, peer_unreachable or peer_cannot_relay. Project seats can reply over the same link.",
    "For local delivery, the server resolves the project's selected orchestrator. A dead selected conversation is resumed. Auto-creation of a missing seat requires operator authority. A message still queued when the seat rotates is carried to the new seat. Recovery under the same key does not resend. Use message_receipt with the returned operationId to check the outcome.",
    RECOVERY_CONTRACT_DESCRIPTION,
  ].join(" "),
  ask_orchestrator_in_parallel: "While the project's orchestrator seat is busy with a turn, start its parallel self for one side ask: a fork of the seat's conversation that answers this one message with the seat's authority (no deploy, no rotation), shows live in the seat's own feed, and queues a note to the seat when it ends. For the voice gateway (the operator's root session) relaying the operator; any other agent is refused with asker_refused and sends to the orchestrator instead. Claude seats only; refused with seat_not_busy when the seat is idle (send to it directly then) and with deputy_limit while another parallel self is running. Idempotent by clientRequestId.",
  seat_tick_settings: [
    "Turbo is off by default. While turbo.active, Delegatus itself moves this project's live Codex conversations to each account's fastest tier and back when it ends; you decide upcoming stages and new launches with serviceTier. turbo.progress counts the switches; verbose:true lists each conversation with its previous tier.",
    "Full autonomy is off by default. Only the operator enables or extends it; this project's seat may shorten or turn it off with why. Read autonomy.active and release.effectiveAskBeforePublish immediately before acting. Log decisions with autonomyDecision including why and undo; verbose:true reads the rules, episodes and log. An ended episode owes one status report with outcome autonomy and its episode key, including when wakes or bridge reports are off.",
    "curation reads or changes the role memory curator timer and shows its latest conversation and result counts; verbose includes its untouched defaults. maintenance reads or changes the board maintenance timer and reads its run records; verbose adds the previous run log.",
    "Read — and change — one project's seat tick: whether Delegatus wakes that project's seat at all, how often, and what your own monitor prompt tells the wake to look at.",
    "Called with no change fields it is a read. `project` defaults to your own, and naming another project's is allowed rather than refused; the answer says which of the two you did, and the record, the board card and the tick's journal all carry who changed whose tick.",
    "`enabled: false` stops work wakes for that project (an ended autonomy episode still owes its report) until someone turns it back on — indefinitely, if that is the decision. `wakeIntervalMinutes` sets how often a wake may be sent (null restores the default hour); the tick cannot wake more often than it checks, so a value under the check interval simply means every check. `untilMinutes` is an optional expiry after which the setting lapses back to the default — omit it and the setting stands until it is changed.",
    "`reason` is the tick panel’s instruction field: what to do next and when to stop. A designated current seat reason write replaces its own lines, author-unknown lines and this project’s earlier seat lines, returning replacedInherited and stamping instructionsReviewedAt. Operator-authored lines stay operator-owned. Other writers replace only their own lines: operator lines from the UI or verified gateway, or notes from the identified seat epoch/session. Lines outside that block retain their text and write dates. A verbose read includes instructionLines with server-derived author and date; callers cannot supply attribution. Wakes separate operator instructions, seat notes and legacy text (author unknown), alongside `monitorPrompt` and derived items. It also explains the cadence on the board card and is required whenever the settings leave the default. It can be set at the default cadence. Instructions over 500 characters are refused without storing a shortened version. Restoring the schedule and `untilMinutes` expiry preserve both fields; `reason: null` clears the same controlled block; known operator lines remain owned by the operator. Restoring the default needs no new reason.",
    "`monitorPrompt` is your own additional prompt for this project's monitor, in your own words: it is appended to every later scheduler-fired wake beside the reasons and items the tick derives, never replacing them or the contract. Send a new `monitorPrompt` to replace it and `monitorPrompt: null` to clear it; to change one line, send `replaceLine`, `removeLine` or `appendLine` instead of the whole note. It is redacted before it is stored and refused, never cut, when it is over the limit the error names. A write answers only `{changed, revision, changedFields, monitorPromptLength}` (plus `project` and `scope` when it changed another project's tick). A read carries `monitorPromptLength`, and `verbose: true` returns the stored note once, as `monitorPrompt`. A wake shows the note only when it changed since the last wake the seat received, and then as a marked preview of a long note. It changes what a wake says and never whether or when one is sent, so a prompt on its own needs no reason and leaves the project on the default tick — and `untilMinutes` expires the on/off and cadence setting, not the prompt.",
    "Every note line keeps its author, date and origin. A line you add or change is recorded as your own conclusion, which the operator sees in the seat panel and can remove; pass `noteOrigin: operator` or `decision` with `noteSource` only for what the operator or that decision actually said. An answer settles its own question and grants or ends no wider permission: when a permission seems missing or used up, ask the operator once and write no ban here. A wake shows each origin, and `verbose: true` returns them as `monitorPromptOrigins` by line number.",
    "A project nobody has configured runs on the defaults, which are exactly the behaviour the tick has always had.",
    "The answer carries each fact once: the reason under `effective` (and under `settings` only when an expiry has set the two apart), and a standing fence as the `fence` object. `verbose: true` adds the stored reason under `settings`, the `defaults` block, and `fenceDetail`, the fence restated as one sentence.",
  ].join(" "),
  account_project_binding: [
    "List and change the bindings that decide which accounts a project's work may run on. `action` is list (the default), add, remove or set-fallback; mutations need `engine`, `accountId` and `project`. Add accepts `fallback:true`; set-fallback requires a boolean `fallback` and an existing binding. At launch, fallback accounts are selected only after primary allowed accounts lose capacity. Named pins retain their choice.",
    "Every answer is a READ of the record. A list answers the whole binding table. An add or a remove answers the row it changed — `engine`, `accountId`, `project`, `changed`, and `bound` re-read from the store after the write — with that project's allowed accounts for that engine; a mutation the re-read does not show is refused rather than reported ok.",
    "A project with no binding for an engine allows every account of that engine, which is exactly the behaviour it has always had; `restricted: false` on an engine's block says so. Binding a project to a subset fences every launch selection for its work: when every allowed account is out of capacity that is reported and the work parks, and an account outside the set is never chosen. Claude work never changes account after it launches: a Claude limit or failed sign-in makes the work wait on its account and asks the operator in a decision form, and only that answer or a manual control (override-stage with an account, a seat rotation naming an account, conversation_migration with an account) moves it.",
    "`project` defaults to your own on a list, and is required to add or remove.",
  ].join(" "),
  claude_cloud_task: "Read saved Claude Cloud task readiness per allowed account without contacting the provider. prepare queues automatic discovery, repair and creation on every allowed account, or accountId, and returns immediately. Read again for the result and relay each localized step with its link. Only the operator, root or this project’s designated seat may prepare. Requires a GitHub repository; the project account pool is the off switch.",
  codex_cloud_environment: "Read saved per-account Codex Cloud environment readiness for a project, or set/clear an account's manual override with expectedRevision and clientRequestId. expectedRevision is the override revision: overrideRevision on every read row (0 before any override exists), not the binding revision, which automatic preparation keeps advancing; a stale one answers conflict with the current overrideRevision. A set override reads discovering, then ready or unavailable with a code and reason by its deadlineAt. Automatic preparation discovers matching GitHub repositories and creates private environments. Reads contact no provider. Only the operator or this project's designated seat sets overrides. Clearing reveals the legacy project override or automatic selection. nextCursor is supplied as after for another page.",
  role_presets: [
    "workerLimit reads the machine default and each project's own worker limit, with current running counts; detail:true adds overrides and the newest 20 changes. Set workerLimit {value: 1..64 or null, project?: project, reason: required text up to 300 characters} to change the machine default or one project's limit; running seats read it at their next wake. Do not combine workerLimit with overrides; expectedRevision applies only to overrides.",
    "Read — and change — which engine, model and effort each role runs on (builder, reviewer, verifier, architect, orchestrator, cleaner, prod-auditor, deployer, maintainer, and the builder and reviewer variants such as `trivial`, `frontend` or `apply-fixes`), the mapping the Settings agent mapping edits and `PUT /api/roles` writes.",
    "Called without `overrides` or `workerLimit` it is a read: per role its `config` and its `variants`, plus the registry `revision`, its `health` and any `resets` a retirement made. `detail: true` adds each role's `shipped` values and whether its prompt text is overridden, and `choices`, every valid model per engine with the efforts each accepts.",
    "`overrides` writes, in the shape of the PUT: `{ [roleId]: { config?, variants? } }`, where a full `{ engine, model, effort }` sets a row and `null` resets it to the shipped default; an absent key is left alone, and `promptScaffold: null` restores the shipped prompt text (a scaffold cannot be set from here). Example: `{ builder: { config: { engine: \"claude\", model: \"claude-sonnet-5-5\", effort: \"high\" } }, reviewer: { config: null } }`.",
    "Only the designated orchestrator seat and the operator's own session write; any other caller reads, and its write is refused with `role_presets_write_refused` before anything else is checked.",
    "The whole write is refused, and nothing is stored, when a row names an engine, model or effort outside the launch catalogue (`role_presets_invalid`, with the offending `violations` and `choices`) or when `expectedRevision` is not the current revision (`role_presets_stale_revision`, carrying the current registry to resend against). `expectedRevision` is optional.",
    "A write answers `{changed, revision, previousRevision, health, rows}`, each row as `{row, before, after}`. The revision check, the write and its audit record are one step under a lock shared by every process that writes the registry: every write, from this tool, from the Settings mapping and from the startup retirement pass, is appended, with who made it, to `role-presets-audit.jsonl` beside role-presets.json, and a write whose record cannot be stored is undone and refused with `role_presets_audit_unavailable`. A change reaches launches that start after it, planned pipeline stages included; running agents keep the runtime they started on.",
    "`project` with `overrides` writes that project's own rows instead: they stand over the machine's for its launches, `null` clears one so the machine's row holds again, and `until` (ISO date and time) ends the rows this write sets. An operator's order for one project goes here. A read with `project` answers that project's effective roles and names its own rows in `projectRows`; a read without it answers the machine's roles and your project's rows beside them. A project row carries engine, model, effort and a Codex service tier.",
    "A stage whose creator named its engine, model or effort keeps them. A write answers those that have not started and still differ from the new row in `plannedStages` (`{pipelineId, stageId, project, row, engine, model, effort, named}`, at most 50, with `plannedStagesTotal`): change each with pipeline_action override-stage. Accounts are not changed here; they stay in account_project_binding.",
    "No role or variant moves onto the Antigravity engine (Gemini) on its own say-so: a write that would is refused whole with `role_presets_antigravity_unconfirmed`, naming the rows. Ask the operator; only after they confirm that move for those rows, resend with `confirmAntigravity` listing them. A row already on Antigravity may change its model or effort without it; moves between Claude and Codex need nothing.",
  ].join(" "),
  voice_tools: "Manage proposed voice-only MCP servers: list, status, propose or remove. Every agent, delegated workers included, may propose. Proposals execute nothing. Credentials are entered only in the voice settings. Only the operator browser may dry-run, approve, reject, configure or remove; MCP remove always refuses with voice_tools_operator_required. After proposing, direct the operator to the voice settings to run and review the probe. Commands are bun or uv; environment variables may not choose the launch (PATH, HOME, LD_*, NODE_OPTIONS, BUN_*, UV_*, PYTHON*, XDG_*); a package launch (bun x, uv tool run) sets no cwd and accepts only a registry package name with an optional version (npm @version or @tag, Python ==version); local scripts require an entryFile pin; HTTP URLs are loopback or HTTPS. Pinned changes return an approved server to pending.",
  grant_agent_browser_access: "Place Delegatus's saved agent browser-check member in the workspace holding your designated seat's own project, with role member, on the operator's authority. Only the currently designated seat itself may call. Identity comes from the server's saved browser login; missing, expired or revoked logins refuse. Omit workspaceId to resolve it automatically, or assert that exact workspace. Another member, workspace or role is refused. Repeats are idempotent and changes are recorded in team activity. Existing workspace managers can reverse the grant through the usual membership controls.",
  auto_updates: [
    "Read — and switch on or off — automatic updates of the Delegatus install that serves this MCP: the same state and the same switch as the Update dialog.",
    "Enabling means: Delegatus follows `main`; once a newer merge's required checks are green it waits for a quiet or stable-work window (the operator not active, no update in progress, enough free memory) and then deploys that revision by itself. A deployment that fails rolls back to the running release, and automatic updates then switch themselves off and say why (`off`) until someone turns them on again.",
    "Called without `enabled` it is a read, open to every caller: `mode`, `availability` (`available`, or why this install cannot update itself), `enabled`, `off` (when and why they switched themselves off), `phase`, `target`, `green`, `blockers` (turn and stage totals plus bounded named `turnList`/`stageList`, `discounted` rows whose host is gone, `unresolved` rows with no liveness record, `busyReason` and `operatorWindowMs`), `drain` (draining start or six-hour operator notice), `decision` (the pending operator choice), `waitingSince`, `longWait`, `changedAt`/`changedBy` and the latest switches as `recentChanges`.",
    "Automatic waiting holds new pipeline stages and autonomous launches for at most ten minutes, then opens admission for ten minutes and exposes `deferred` with reason `launch-hold-expired` and a retry time. A quiet minute admits the update; after two minutes without new starts it can also admit as soon as all live turns and stages finish. Running work is protected through final admission. Fresh checks, ancestry, healthy processes, idle controllers, operator inactivity, readable evidence and memory still gate admission. Accepted deployment custody lasts through success or observed rollback. Only verified live turns count; dead hosts and turns silent beyond the shared ten-minute stall window without active-check evidence do not count. Long tools, verified child checks and new accepted turns remain protected. Unverified launches are separate `unresolved` diagnostics with at most five minutes of grace. A launch refused with `launch_held_for_update` names the wait in `waitingFor`.",
    "`enabled: true|false` writes, and answers the same view afterwards. Only the designated orchestrator seat of the Delegatus project and the operator's own session write; any other caller, a seat of another project and a seat's parallel self included, is refused with `auto_updates_write_refused` (with a `reason`) before anything changes. Turning them on where `availability` is not `available` is refused with `auto_updates_unavailable`.",
    "Every write is recorded with who made it and when, on the setting and in the Update dialog's history. Idempotent by clientRequestId.",
  ].join(" "),
  show_visual: `Draw one figure in the chat, in its place among your answer; nothing is stored. kind and data are those of the fenced blocks in this server's instructions, plus kind table {"columns":["Lane"],"rows":[["a"]]}; for mermaid, data is the diagram's text. At most ${VISUAL_CALL_MAX} characters in all; a fenced block holds more. Answers that it is shown, or which field is wrong.`,
  account_limits: "Read each account's last observed usage: per account `engine`, `accountId`, `active`, `nextChosen` (the account the reset-aware selector would choose for unpinned work in the caller's project, when available), `fresh` (recent enough for launch selection to act on), `plan`, the `session` and `weekly` windows and every metered model tier as {usedPercent, resetsAt}, and `observedAt`. Narrow with `engine` and `accountId`; the next choice is computed before narrowing. A read of the durable observations the accounts panel shows; it never asks a provider.",
  issue_report: [
    "Prepare a Delegatus bug report through the dedicated issue-reporter. Any identified session can prepare a preview. Publication requires a saved decision on its exact text.",
    "action hints takes title and body and returns advisory matches with their class, span and location. Review the whole text and remove identifying content and operator quotes.",
    "action preview takes title, body and privacyJudgment (assessment, removed, harmlessHints with reasons, uncertainties, and disposition clear or operator-review). It stores the text and returns its digest, remaining hints and any source warnings.",
    "action show takes digest and returns the stored text, judgment, hints, warnings and localized previewText. The seat shows previewText in chat and passes approvalForm.issueReport to publish_prototype_review without taskId.",
    "The operator may approve any preview. The current local Legatus may use legatus_decide on a clean report for the repository in Delegatus's manifest when both the installation switch and the operator's separate issue-report policy are enabled. Any hint or unavailable hint source leaves the form for the operator.",
    "action publish takes digest. A designated seat files the stored title and body after the newest matching form in its seat lineage has an explicit approving choice. Edits need a new preview and form. Operator amendments take effect before publication. A successful call returns issueUrl. Replaying a digest returns the same issue. An uncertain outcome is reconciled before another write.",
    ISSUE_REPORT_RESPONSE_RULE,
    "In a repository this installation declared as an App repository the issue is filed as the Delegatus GitHub App and is refused when that credential is unavailable; no person's credentials are used instead. Idempotent by clientRequestId, and a preview that was published answers its issue again instead of filing a second.",
  ].join(" "),
  telegram_bot_chats: [
    "List the chats the connected Telegram bots know: per chat `chat` (the alias, else the chat id — the value the other telegram_bot_* tools take), `title`, `type`, `isForum`, `member`, `postAllowed` with `postRefusal` in words when false, `seesAllMessages` with `visibilityNote`, `lastMessageAt` and `storedMessages`; plus the receiving bot's `receiving` state and note. Top-level `bots` lists connected bots; each chat carries `bots` with per-bot membership, posting and topic rights, reason and checkedAt. Membership is checked directly with Telegram, cached and refreshed after refusals.",
    "A chat appears once the bot has been added to it or has received a message there. Only chats the operator allowlisted with an alias accept posts. Left or removed chats are hidden unless includeInactive is true.",
    "With no bot connected the answer is still ok, with `connected: false` and a note. Every answer carries `limits`: " + TELEGRAM_BOT_LIMITS.join(" "),
  ].join(" "),
  telegram_bot_send: [
    "Post through the operator's Telegram bot into an allowlisted chat. `chat` accepts its alias, chat id, @username or t.me chat/topic link. A topic link supplies `topicId` unless one is given explicitly.",
    "`format` is plain (default) or html (Telegram's HTML subset: b, i, u, s, code, pre, a, blockquote, tg-spoiler). Plain text over 4096 characters is split into up to 4 messages; html over 4096 characters after entity parsing is refused. `replyToMessageId` replies to a message in that chat, `topicId` posts into a forum topic, `silent` sends without a notification.",
    "The post is attributed in Delegatus to your conversation, resolved server-side. A chat outside the allowlist is refused before anything is sent (chat_not_allowed, bot_not_in_chat, chat_unknown, bot_not_connected). The chat's assigned bot is tried first, then the receiving bot and sending bots that may post. Private chats use the receiving bot alone. Explicit membership or rights refusals allow fallback; ambiguous failures never resend through another bot. Success carries sentBy and refusals; failures carry per-bot refusals with codes including not_enough_rights. Telegram's own refusals come back as forbidden (blocked, removed, or a user who never wrote to the bot), format_invalid, or rate_limited with retryAfterSeconds.",
    "A refusal answers ok:false with the bot's code as `code` and `retryable` saying whether a retry under a NEW clientRequestId may help (true only for rate_limited, network_failed, timed_out, telegram_failed); send_partial adds `details.sentMessageIds`.",
    "Reusing clientRequestId returns the posted message ids or send_uncertain (not retryable) for an unconfirmed send.",
    telegramPlainFormat,
  ].join(" "),
  telegram_bot_send_media: [
    "Post a JPEG or PNG photo or a 2–10 photo album to an allowlisted chat. `images` is an array of {path, caption}; each path is absolute on the Viewer host and must resolve, symlinks followed, under the same document roots as telegram_bot_send_document (by default `handoff/` in the Viewer host's home). Hidden paths and the Delegatus state directory are refused. Every file is checked and loaded before Telegram is called; photos are limited to 10 MB and captions to 1024 characters. Captions, requested paths and resolved aliases are screened for credentials before upload; document_secret gives the class and safe field location.",
    "`format` is plain (default) or html for captions. `replyToMessageId`, `topicId`, `silent`, chat links, attribution and clientRequestId work like telegram_bot_send. Success returns ordered messageIds, sentBy and refusals. Replay returns the receipt or send_uncertain for an unconfirmed send. Sent images appear in telegram_bot_messages with direction out and the kind Telegram gave each one: normally photo, or document when Telegram returned a document. When its answer names no media, as is always so for a clone, the kind is photo after the method used.",
    telegramPlainFormat,
  ].join(" "),
  telegram_bot_send_document: [
    "Post a file or long report to an allowlisted Telegram chat. MP4 files are delivered as streaming videos (sendVideo). Other files use sendDocument.",
    "The file is sent directly after the server checks it; an owner confirmation is never requested. Office formulas and computed content do not require approval.",
    "`document.path` is absolute on the Viewer host and must resolve, symlinks followed, under a document root the operator set in the Telegram panel (by default `handoff/` in the Viewer host's home), so write reports there first. Hidden paths and the Delegatus state directory are refused.",
    "Types are .md .markdown .txt .log .json .csv .pdf .png .jpg .jpeg .html .xlsx .docx .pptx .mp4, non-empty, at most 20 MB. Text and Office files, captions, paths and send metadata are screened for private keys, tokens and credentials (including `password: word` assignments). A match returns document_secret with its class, line and safe field or Office package-member location. Remove the credential before sending. Excel formulas, calculated text, conditional formatting, defined names, number formats and recalculation settings are supported. Office inspection includes expanded ZIP members, decoded XML and embedded Office packages up to two levels deep, with a 20 MB total expanded limit and at most 4096 entries across all levels. An Office package that cannot be fully inspected, including one that embeds an OLE object or nests packages deeper, returns document_invalid. Other refusals include document_outside_roots, document_forbidden_path, document_type and document_too_large.",
    "`operatorOrder` {quote, via?} is only for a secret the operator explicitly ordered delivered to them: quote the order (without the secret) and set via to operator (default) or owner_relay. The caller must be the operator's own session or a project's current seat; `chat` must be the paired owner's private chat with the bot, never a group or another person. The file's content is then sent even when the secret scan matches; paths, filename and caption are still screened. An audit row records who ordered, who sent, the secret class, the time, the chat and the message, never the value. Refusals are secret_order_refused and secret_order_chat_refused. Without operatorOrder every chat and caller keeps the document_secret refusal.",
    "`document.filename` is the shown name (default the file's own name) and must keep the file's type class (for example, a .md may be shown as .txt). Office filenames keep their extension. `document.caption` accepts up to 1024 characters, as plain text or HTML according to `format`. `replyToMessageId`, `topicId`, `silent`, chat links, attribution and clientRequestId work like telegram_bot_send: a completed send replays its receipt, an unconfirmed one answers send_uncertain instead of sending twice. Success includes sentBy; per-bot refusals and selection follow telegram_bot_send. The post appears in telegram_bot_messages with its filename and the kind Telegram gave the file: normally video for an MP4 and document for other files, so an MP4 with kind document did not arrive as a video. When Telegram's answer names no media, as is always so for a clone, the kind follows the method used and does not confirm what the file became.",
    telegramPlainFormat,
  ].join(" "),
  relay_answer: relayAnswerDescription,
  relay_service_tools: "Only while you answer a relay message as its owner: the chat service tools for that message. op list searches the compact index; op describe (names) returns parameters and guidance; op call (calls: up to four {tool, arguments, cursor}) runs direct tools under the relay call, output and confirmation limits. in_progress means repeat unchanged. Ready photos and video frames include image content beside metadata; in code mode, forward image blocks with image(block). Reuse unexpired photo refs as seed_media_refs only on generate_image or update_self_profile_photo. Video frames cannot be seeds. relay_answer attachments can select media_ref from this request. Refused in any other conversation and once answered.",
  relay_trusted_requesters: "Manage trusted requesters for one relay target. The installation operator's own conversation can list entries and propose start_enrolment, confirm, decline or remove. Use the exact entry id from list. A proposal returns a single-use path to open on the Delegatus board. The signed-in owner reviews and approves it there. The enrolment code is shown in the owner browser after approval.",
  relay_clones: "Manage Celestia clones of this installation's pairing. The operator or a designated seat can list, create, check status, cancel, generate portraits, and choose a photo. On an open request, avatar takes requestId and an optional prompt and starts a background job. Call avatar with the returned jobId and wait:true to check for ready previews. Use set_photo with requestId and one returned candidate, a file under the Viewer host's document roots, or none:true. Set the photo before giving the owner the Telegram link to confirm. If there are multiple pairings, specify the relay id from list. Use clientRequestId on create, cancel, avatar starts and set_photo.",
  relay_owner_history: [
    "Read the operator's Telegram and, where Celestia offers it, reply and remember there. action chats is the directory of the groups where Celestia or a clone is present: one list across the groups of every enabled target of the owner's pairing, each once, with optional query (title match), kind and cursor/limit pages. Each entry has chat (a handle: copy it into messages or media, never build one), kind, title, via (the clone or bot it reads through) and channels (clone_post when the clone can post there; null when unknown). kind business or clone_private lists those chats instead, exactly as business_chats or private_chats does; the default lists groups only. incomplete names targets that could not be read on this call. action groups lists the destination target's groups. action messages reads one page for chat in the operator's stored time zone. Use inclusive from/to dates, or supply since (inclusive send time) or sinceMessageId (exclusive message ID), one lower bound at a time. Bounds intersect any date range. With a lower bound and no dates, the end time is fixed by the first request. With no dates or lower bound, request today. order defaults to oldest-first; use newest-first to read from the end. topicId selects one forum topic. To continue, pass action messages and nextCursor as cursor. The cursor carries the original filters, dates and time zone. nextCursor null ends the range. The owner-tools switch defaults OFF. oldestStoredAt marks retained history. editsReported says whether the service reports edits; editedAt marks one. Media includes kind, fileName, mimeType, size, duration, dimensions and fetch availability when the service supplies them. Older services cannot report edits or all media facts. Telegram-side deletions may remain stored. Author ids are excluded. Live relay agents replying in Telegram cannot read this history. No MCP receipt is stored, even with an explicit clientRequestId.",
    "action media takes chat, messageId and optional directory: pass your LLV_EVIDENCE_DIR, an existing directory under the installation's evidence root; the default is evidence/relay-media. It streams one photo, document or video through the paired service, up to 2 GiB, and returns done with path, kind, mimeType, size and SHA-256 only after verification. Repeat the identical call on in_progress to join the same job. not_offered means the paired service must implement relay_owner_media first; too_large names the limit and how to lift it. Files, their contents and original names stay private to this conversation: never copy them into reports, messages to other agents, tasks, commits, pull requests, issues, lessons, Telegram hand-off folders or other chats.",
    "For messages and media, not_in_owner_chat means the selected Celestia clone is not in the Telegram group.",
    "Celestia fences: private_* needs relay_owner_clone_private, business_* relay_owner_business, memory_* relay_owner_memory; while one is off the action answers reason fence_off naming it, and nothing is read or sent. fence_unconfirmed means Celestia's service description could not be read, so nothing was read or sent either: repeat the call later. These actions are for the operator's own conversation and designated seats; every other caller, including one Delegatus cannot identify and a conversation that answered a trusted requester or guest, gets caller_refused. private_chats lists the clone's private chats (q, limit); private_messages reads one, like messages with a positive chat. business_chats lists the owner's Business chats (q, limit, canReply, windowEndsAt). For the next page of either list repeat the same q with nextCursor as cursor; cursorReset true means the list restarted from page one, so drop the earlier pages. Reason paused on a reply means the owner's Telegram Business connection is switched off. business_reply proposes a reply in one: content text, or file with an optional content caption, filename, mimeType and sendAs; Celestia shows the owner a preview to confirm in Telegram, so nothing reaches the customer until they do. Read the outcome with business_reply_status and the returned replyId or the same clientRequestId. file_too_large (413) and file_type_refused (415) are Celestia's refusals. memory_list, memory_save (kind, title, content) and memory_delete (documentId) act on a group's chat memory; topicId selects a topic. business_reply and memory_save need clientRequestId: repeat the identical call with the same key after outcome_unknown and Celestia acts once; a different payload needs a new key. budget_full reports used and limit in characters.",
    "action owner_tools with state on or off proposes changing this installation's owner-tools switch. Nothing changes until the installation owner approves: the answer gives a single-use confirmationPath to open on the Delegatus board and its expiresAt; unchanged means the switch already holds that value. Seats, the operator's own conversations and an owner relay run may propose; trusted requesters and guests are refused.",
    "Use history only to answer the operator in this conversation. Never copy message text, names, usernames, chat titles or chat ids into bridge reports, requests or messages to other agents or seats, spawn prompts, task text or details, files, commits, pull requests, issues or lessons. A report may say the answer is in this conversation.",
  ].join(" "),
  telegram_bot_reactions: [
    "Read the reactions available in an allowlisted Telegram chat using a connected Bot API bot. Use the chat alias or ID from telegram_bot_chats.",
    "The result's catalog is {kind: 'explicit', reactions: [...]} when the chat sets a list, including an empty list when no reactions are allowed. {kind: 'standard'} means Telegram's standard emoji reactions are available. Paid entries in an explicit catalog are visible but cannot be set by bots.",
  ].join(" "),
  telegram_bot_set_reaction: [
    "Set one reaction on a specific message in an allowlisted Telegram chat using a connected Bot API bot. Supply the chat alias or ID and the message ID within that chat.",
    "Use {type: 'emoji', emoji: '👍'} or an explicitly allowed {type: 'custom_emoji', custom_emoji_id: '…'} from telegram_bot_reactions. The bot's reaction replaces its prior reaction on that message. Paid reactions return reaction_paid_unsupported. Unavailable reactions return reaction_not_allowed. Telegram's per-message limit returns reaction_limit_reached. If delivery is uncertain, reaction_uncertain means Telegram may have applied the change.",
    "Telegram applies an album reaction to the first surviving message in the album.",
  ].join(" "),
  telegram_bot_messages: [
    "Read recent messages the operator's Telegram bot received in one chat, newest first, from Delegatus's local store — a bot has no history API, so only what arrived while it was connected exists.",
    "`chat` is the alias or chat id from telegram_bot_chats; reading is not limited to allowlisted chats. Page with `limit` and the answer's `nextCursor`; `since` (ISO time, inclusive) bounds how far back; `maxChars` truncates each text (`truncated: true`). Messages the bot posted appear with direction out and `sentBy` naming the posting conversation.",
    "`storedSince` is the oldest stored message; nothing older exists locally. Every answer carries `limits` and the chat's `visibilityNote`, which says whether the bot sees every message there.",
  ].join(" "),
  rotate_orchestrator: "Explicitly hand a project's orchestrator seat to a fresh successor: bounded handoff (predecessor transcript reference, open tasks, optional notes), atomic designation switch, manager-authority-only revocation of the predecessor, bidirectional lineage. Callable from any session, including the seat rotating itself; the answer and the durable record both name who triggered it. Never triggered automatically. With closeStuckIntent it rotates nothing and closes the stuck pending intent instead.",
};

const clientRequestIdSchema = z.string().min(1).describe("Stable idempotency key for this logical call. Copy it unchanged for uncertain execution and retry with identical arguments or the tool's recovery read. To correct a refused call, change its payload under a new key only after proving no effect. Use a distinct key for each distinct new operation.");
/** Lesson text limits count code points, as the role memory store does; a
    UTF-16 bound would refuse valid text in supplementary scripts. */
const lessonTextSchema = (min: number, max: number) => z.string()
  .superRefine((value, ctx) => {
    const length = lessonTextLength(value);
    if (length < min || length > max) ctx.addIssue({ code: "custom", message: textLengthError("", length, max, "normalized Unicode code points", min) });
  })
  .describe(`${min}–${max} Unicode code points after trimming and collapsing whitespace. Recommended target: ${max === RULE_MAX_CHARS ? 240 : max === WHY_MAX_CHARS ? 120 : Math.floor(max * 0.75)}. The hard maximum remains ${max}.`)
  .meta({ "x-length-unit": "Unicode code points", "x-normalization": "trim and collapse whitespace", "x-normalized-minLength": min, "x-normalized-maxLength": max });
/* #1490: the one recovery switch. Excluded from the argument digest, so the
   same logical call with and without it is one call. */
const recoveryOnlySchema = z.boolean().optional()
  .describe("Default false. true: read what became of the call already made under this clientRequestId with these same arguments, and never claim an absent key or start any work — an absent claim is answered unknown (the original may still be on its way), nothing is written under the key, and nothing is disclosed — without a claim no durable binding establishes whose work a downstream record would be. false: claim and dispatch once if the key is new; otherwise recover exactly as with true. Excluded from the argument digest.");
/* #844 §7: the selected-card reference an operator turn carried, in either of
   the two forms a caller actually holds — the `ctx=` token copied off the
   structured-user marker, or that token already decoded. The object stays open
   because the reference is versioned and validated by its own parser; a schema
   that pinned today's fields would reject tomorrow's evidence at the door. */
const selectedContextSchema = z.union([z.string().min(1), z.record(z.string(), z.unknown())]).optional()
  .describe("Selected-card reference from the operator's turn (the `ctx=` marker token, or the decoded object). Resolves the conversation through a bounded identity lookup — no operator_snapshot needed.");
const conversationArchiveTargetSchema = z.object({
  conversationId: z.string().min(1).optional()
    .describe("Durable Delegatus conversation id. Archive and unarchive actions expand it to every registered generation path."),
  transcriptPath: z.string().min(1).optional()
    .describe("Exact board transcript path, including a spawn:<launchId> placeholder. Archive and unarchive actions preserve it and add every generation of the resolved conversation."),
}).strict().refine((target) => Boolean(target.conversationId || target.transcriptPath), {
  message: "conversationId or transcriptPath is required",
});
const entityIdSchema = z.string().min(1);
const snapshotStringSchema = z.string()
  .min(MIN_SNAPSHOT_STRING_LENGTH)
  .max(MAX_SNAPSHOT_STRING_LENGTH);
const snapshotPathsSchema = z.array(snapshotStringSchema)
  .max(MAX_SCOPE_PATHS)
  .refine((paths) => new Set(paths).size === paths.length, {
    message: "scope.paths must contain unique paths",
  });
const snapshotScopeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.enum(VIEW_SCOPE_KINDS).exclude(["paths"]),
  }).strict(),
  z.object({
    kind: z.literal("paths"),
    paths: snapshotPathsSchema,
  }).strict(),
]);

/* #1026: the stage contract, published rather than discovered. A caller that
   composed stages from `array of objects` alone learned id, kind, role shape,
   the runtime-override seam and the `next` edges through seven sequential
   rejections. Everything the engine's normalizer accepts is declared here; the
   object stays open (`passthrough`) and the semantic rules — id uniqueness,
   edge targets, review-loop reachability, role parameter values — stay with the
   engine, which now answers with all of them at once. */
const agentMemoryMaxSchema = z.number().int().min(2 ** 30).max(2 ** 40).nullable().optional()
  .describe("Agent memory cap in bytes, 1 GiB through 1 TiB; null inherits. Launch clamps to the shared machine budget.");

const cloudLimitMinutesSchema = z.number().int().min(CLOUD_LIMIT_MIN_MINUTES).max(CLOUD_LIMIT_MAX_MINUTES).nullable().optional()
  .describe(`How long a submitted Codex Cloud or Claude Cloud turn of this stage is observed, in minutes from its task receipt, ${CLOUD_LIMIT_MIN_MINUTES} through ${CLOUD_LIMIT_MAX_MINUTES}; null or omitted takes the default of ${CLOUD_TURN_LIMIT_MS / 3_600_000} hours. Preparation and submission keep their own 30 minutes. Local runs ignore it.`);

const pipelineStageSchema = z.object({
  runtime: z.enum(["local", "codex-cloud", "claude-cloud"]).optional()
    .describe("Stage execution location. Omitted inherits the project default. codex-cloud runs Codex reviewer, verifier and builder/fix stages and claude-cloud runs Claude reviewer, verifier, architect and builder/fix stages, each on the published lane branch. A Codex Cloud failure stops the stage with its reason; local execution requires an explicit override. Claude Cloud retains a visible local fallback with its cause."),
  agentMemoryMaxBytes: agentMemoryMaxSchema,
  cloudLimitMinutes: cloudLimitMinutesSchema,
  /* Bounds here stay exactly as wide as the engine's: it trims before it
     checks, so a padded id it accepts must not be refused at the door. */
  id: z.string().regex(/^\s*[A-Za-z0-9_-]{1,64}\s*$/u)
    .describe("Stage id, unique within the pipeline: 1–64 characters of A–Z a–z 0–9 _ - (surrounding whitespace is trimmed). Referenced by next and onFail."),
  kind: z.enum(["run", "review-loop"])
    .describe("run: an agent conversation that does the work. review-loop is retired: new writes refuse with STAGE_KIND_RETIRED. Preview and explicitly convert stored legacy definitions to run reviewer/fix stages."),
  "prompt": z.string().min(1)
    .describe(`Instruction for this stage's agent, appended to its role scaffold. Up to ${MAX_STAGE_PROMPT_LENGTH} characters once trimmed. {{task}} renders the pipeline task and {{prev.output}} the previous stage's final prose output; a prompt that places neither still receives the previous output as a labelled section appended after the instruction.`),
  next: z.string().nullable().optional()
    .describe("Pass successor: the id of the stage this one hands to when it passes, or null to end the chain. DEFAULTS TO null — without it nothing follows this stage, and a review-loop nothing points at is rejected as unreachable."),
  onFail: z.object({
    to: z.string().describe("Stage id this stage returns to on a fail verdict."),
    maxRounds: z.number().int().min(1).max(MAX_FAIL_EDGE_ROUNDS).optional()
      .describe(`How many times this stage reviews before its budget is spent (default ${DEFAULT_FAIL_EDGE_ROUNDS}). More than 3 requires an explicit value.`),
    onExhausted: z.enum(PIPELINE_FAIL_EDGE_EXHAUSTIONS).optional()
      .describe("What a fail on the last round does. advance (default): the fail target fixes the last findings. After that fix, a nonterminal gate follows THIS stage's pass edge. A terminal gate (next:null) completes after the last fix passes. Its findings stay in the lane record. A fix loop from another gate permits a new handoff through a previously spent gate; rounds remain cumulative. stop-after-fix: after the last fix the lane waits in needs_review if the head changed; use it when the operator asked to look before merge. park: stop before the last fix (one more review after maxRounds fail loops). The project merge setting and required checks govern merging."),
  }).nullable().optional()
    .describe("Fail successor for a run stage. Retained legacy review-loop stages have no fail edge and cannot execute."),
  role: z.object({
    roleId: z.enum(ROLE_IDS)
      .describe(`Role preset from the shared registry; it supplies the stage's prompt scaffold and its default engine/model/effort. ${PIPELINE_DISALLOWED_ROLE_IDS.join(", ")} is refused inside a pipeline (it needs an interactive deploy confirmation).`),
    params: z.record(z.string(), z.union([z.string(), z.number()])).optional()
      .describe("Values for the role's declared parameters, substituted into its scaffold. Only the role's own keys, validated against the registry."),
  }).strict().optional()
    .describe("Role reference ONLY. Runtime overrides do not go here — put engine/model/effort/access on the stage itself."),
  engine: z.enum(["claude", "codex", "antigravity"]).optional()
    .describe("Stage-level engine override; defaults to the role's registry engine."),
  model: z.string().nullable().optional()
    .describe("Stage-level model override, or null to inherit the role default. Must be a model the stage engine supports."),
  effort: z.string().nullable().optional()
    .describe("Stage-level effort override, or null to inherit the role default. Must be an effort the stage engine supports."),
  serviceTier: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).nullable().optional()
    .describe("Codex service tier: a catalog id, or null to inherit the role tier. Explicit default or standard opts out of a role tier."),
  access: z.enum(["read-only", "read-write"]).optional()
    .describe("Repository mutation policy enforced at settlement. A review-loop stage is always read-only. This does not select the sandbox or remove network, SSH, gh, or read tools."),
  sandbox: z.enum(["full", "restricted"]).optional()
    .describe("Tool/network boundary, independent from access. Defaults to full host access. restricted enables the engine sandbox without changing the repository mutation policy."),
  outputs: z.array(z.string().min(1).max(MAX_STAGE_OUTPUT_PATH_LENGTH)).min(1).max(MAX_STAGE_OUTPUTS).optional()
    .describe("Repository-relative files or directories a run stage may produce. For read-only run stages, the controller records only these paths and refuses every other worktree change or agent-created commit. Review-loop stages cannot declare outputs."),
  account: z.string().nullable().optional()
    .describe("Account this stage runs on (#1279), or null to let the project's own selection choose. Honored only when the pipeline's project allows that account; an account outside the project's allowed set is refused with the allowed ones named. A project with no binding allows every account."),
}).passthrough();

/* #1016: the typed target contract, published rather than guessed. `target` was
   declared as a free-form record with a prose list of kind names, so the
   discriminator and every per-kind field lived only in `FocusTarget` — five
   plausible guesses in a row were rejected with one undifferentiated sentence.
   Each branch here is exactly as wide as `isFocusTarget`, and each stays open
   (`passthrough`) so the binding, not the protocol boundary, answers a
   mis-shaped target with the sentence that names the way through. The
   conversation branch is the one that carries two accepted forms, so both its
   fields are optional here and the binding requires one of them. */
const focusTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("conversation"),
    conversationId: z.string().min(1).optional()
      .describe('Durable "conversation_…" id, resolved server-side to that conversation\'s current transcript. The form to prefer: it survives resume and migration, which a path does not.'),
    path: z.string().min(1).optional()
      .describe("Transcript .jsonl path of the conversation. Accepted alongside conversationId; supply at least one."),
  }).passthrough().describe("A conversation card, named by durable id or by transcript path."),
  z.object({
    kind: z.literal("pipeline"),
    pipelineId: z.string().min(1).describe("Pipeline id; the request frames that pipeline's group on the board."),
  }).passthrough(),
  z.object({
    kind: z.literal("stage"),
    pipelineId: z.string().min(1).describe("Pipeline the stage belongs to."),
    stageId: z.string().min(1).describe("Stage id within that pipeline. Resolves to the stage slot before it materializes and to the running agent's conversation afterwards."),
  }).passthrough(),
  z.object({
    kind: z.literal("flowRound"),
    flowId: z.string().min(1).describe("Review flow id; the request frames that flow's deck."),
    round: z.number().int().min(0).describe("Round number within the flow, from 0."),
  }).passthrough(),
  z.object({
    kind: z.literal("task"),
    taskId: z.string().min(1).describe("Board task id."),
  }).passthrough(),
  z.object({
    kind: z.literal("draft"),
    draftId: z.string().min(1).describe("Board draft id. A draft exists only on the operator's canvas, so this target also needs the top-level project argument."),
  }).passthrough(),
  z.object({
    kind: z.literal("region"),
    project: z.string().min(1).describe("Project whose board the rect is in."),
    rect: z.object({
      x: z.number(), y: z.number(),
      w: z.number().min(0), h: z.number().min(0),
    }).passthrough().describe("World-space box, in the board's own geometry."),
  }).passthrough().describe("A board area. Geometric targets accept intent \"show\" only."),
  z.object({
    kind: z.literal("point"),
    project: z.string().min(1).describe("Project whose board the point is in."),
    x: z.number(), y: z.number(),
    zoom: z.number().gt(0).optional().describe("Optional explicit zoom; otherwise the point frames a card's worth of context around itself."),
  }).passthrough().describe("A board coordinate. Geometric targets accept intent \"show\" only."),
]).describe(
  `Typed focus target, discriminated by "kind": ${FOCUS_TARGET_SHAPES.map((shape) => `${shape.kind} — ${shape.example}`).join("; ")}.`,
);

function boundedNumericInput(toolName: McpToolName, fieldPath: string): z.ZodType {
  const spec = MCP_BOUNDED_NUMERIC_ARGS[toolName]?.find((candidate) => candidate.path.join(".") === fieldPath);
  if (!spec) throw new Error(`missing bounded numeric MCP specification for ${toolName}.${fieldPath}`);
  return z.json().optional().describe(
    `Integer ${spec.min}..${spec.max}. Numeric strings are coerced, out-of-range values clamp to the nearest bound, and other values use ${spec.fallback}.`,
  );
}

const taskHoldInputSchema = z.object({
  kind: z.string().describe(`Why work is waiting: ${TASK_HOLD_KINDS.join(", ")}. worker is a wait for a free worker slot: a worker cap, a launch not admitted yet, or capacity another lane will free; use it for every slot wait. resource is a shortage on the machine such as memory or disk; say which one in note, since the card shows it. limit is an account usage limit, with until. Kinds are trimmed and case-insensitive. Unknown kinds normalize to unstated with a warning in notes.`),
  ref: z.union([utf16Text(500, 0, false, null), z.number().int().positive()]).optional().describe("Decision round id or this task's step id for operator holds, task id for task holds, PR or issue reference, or external URL. Only operator, task, pr, issue and external store ref. Use the exact reference, up to 500 UTF-16 code units."),
  note: normalizedUtf16Text(200, value => value.replace(/\s+/g, " ").trim()).optional().describe("One short sentence saying what ends the wait; whitespace is normalized; hard maximum 200 UTF-16 code units, recommended target 150. An overage is refused. Omitted when no reason is known."),
  until: z.string().optional().describe("ISO date for limit or postponed waits."),
}).describe("Structured reason a task or checklist step is waiting. Provenance and since are assigned by the server.");

const taskStepsInputSchema = z.array(z.object({
  id: utf16Text(40, 1, false, null).regex(/^[a-zA-Z0-9_-]{1,40}$/).describe("Stable step id: 1–40 ASCII bytes, letters/digits/underscore/hyphen only. Copy the exact id; never truncate it."),
  text: utf16Text(120, 1, true),
  state: z.enum(["done", "open", "dropped"]),
  ref: z.union([normalizedUtf16Text(200, value => value.trim()), z.number()]).optional().describe("Optional complete reference: at most 200 UTF-16 code units after trimming. Copy its exact supported identity; never truncate it to fit."),
  hold: taskHoldInputSchema.nullable().optional().describe("Why this open step is not moving; null clears its reason."),
})).max(TASK_STEPS_LIMIT, { error: issue => `steps must contain at most ${TASK_STEPS_LIMIT} items; actual count is ${Array.isArray(issue.input) ? issue.input.length : 0}` }).describe("Up to twenty checklist steps. Pipeline references derive live step motion; other references are links.");

const taskSummaryInputSchema = z.object({
  headline: storedUtf16Text(TASK_SUMMARY_HEADLINE_LIMIT, 1, collapseSpaces, "whitespace collapse and trimming"),
  text: storedUtf16Text(TASK_SUMMARY_TEXT_LIMIT, 1, collapseSpaces, "whitespace collapse and trimming"),
  left: storedUtf16Text(TASK_SUMMARY_LEFT_LIMIT, 0, collapseSpaces, "whitespace collapse and trimming").optional(),
});

// A curator must be able to keep and layer a whole scope in one partition.
// Even ignoring ids and line formatting, every new rule costs RULE_MIN_CHARS.
const curatorScopeCapacity = Math.floor(Math.max(...Object.values(ROLE_MEMORY_BOUNDS)) / RULE_MIN_CHARS);
const curatorArchiveSchema = z.array(z.object({ id: z.string(), reason: z.enum(["task-specific", "stale", "in-code", "in-instructions", "no-reader", "contradicted", "duplicate", "budget"]), against: z.string().optional(), where: z.string().max(512).optional(), note: utf16Text(1000, 1, true) }).strict()).max(512).optional();

export const TOOL_INPUT_SCHEMAS: Record<McpToolName, z.ZodObject> = {
  link_check_address: z.object({ clientRequestId: clientRequestIdSchema.optional() }).strict(),
  link_propose: z.object({ clientRequestId: clientRequestIdSchema, address: z.string().min(1).max(2048).describe("The other install's https address, with no path."),
    name: z.string().min(1).max(100).optional().describe("What to call the other machine here."),
    project: z.string().min(1).max(512).optional().describe("A repository key or name to share on both machines with this link; a seat names its own project.") }).strict(),
  link_share_project: z.object({ clientRequestId: clientRequestIdSchema, project: z.string().min(1).max(512).optional(),
    machine: z.string().min(1).max(100).optional().describe("A linked machine's name or install id.") }).strict(),
  start_project: startProjectInput,
  github_app_connect: z.object({ clientRequestId: clientRequestIdSchema, repository: z.string().min(1).max(1024), owner: z.string().min(1).max(39).optional(),
    permissions: z.record(z.string().regex(/^[a-z][a-z_]{0,63}$/), z.enum(["read", "write"])).optional() }).strict(),
  pipeline_checks: z.object({ clientRequestId: clientRequestIdSchema, pipelineId: entityIdSchema, stageId: entityIdSchema.optional(), scope: z.enum(["stage", "lane", "project"]), execution: z.enum(["cloud", "local"]).nullable() }),
  set_form_deadline: z.object({
    clientRequestId: clientRequestIdSchema,
    reviewId: z.string().regex(/^pr_[a-f0-9]{32}$/),
    at: z.string().datetime({ offset: true }),
    basis: z.string().min(1).max(1200),
  }).strict(),
  record_operator_decision: z.object({
    clientRequestId: clientRequestIdSchema,
    quote: z.string().trim().min(1).max(2000).describe("The operator's own words, copied exactly from their message; line breaks and spacing may differ."),
    question: z.string().trim().min(1).max(300).describe("What was decided, as a question. Keep the wording when you call again about the same decision."),
    decision: z.string().trim().min(1).max(300).describe("What the operator chose, in plain words; one of options when you list them."),
    options: z.array(z.string().trim().min(1).max(120)).min(1).max(6).optional().describe("The alternatives that were on the table."),
    recommendation: z.string().trim().min(1).max(300).optional().describe("What you had recommended."),
    comment: z.string().trim().min(1).max(2000).optional().describe("Conditions the operator attached."),
    conversationId: entityIdSchema.optional().describe("Where the operator wrote it, when that is not your own conversation."),
    messageRef: entityIdSchema.optional().describe("One of the candidates a quote_ambiguous refusal listed."),
    project: z.string().trim().min(1).max(200).optional().describe("Legatus only: the project the decision is about. Omitted, the project of the conversation."),
    replaces: z.string().trim().min(1).max(300).optional().describe("decisionId of the earlier decision the operator changed in this new message; form:<reviewId>/<questionId> for a form answer."),
    separateFrom: z.array(z.string().trim().min(1).max(300)).min(1).max(20).optional().describe("The decisionIds this same message already holds, when the operator made one more decision in it."),
    order: z.object({
      scope: z.enum(ORDER_SCOPES).describe("How far it reaches: task (one task), project (this project), machine (every project on this machine)."),
      term: z.enum(ORDER_TERMS).optional().describe("task: ends when the task is done. date: holds until until. changed: holds until the operator says otherwise. Defaults to date with until and to task with taskId."),
      until: z.string().trim().min(10).max(40).optional().describe("2027-01-15 (through that day) or an ISO 8601 instant."),
      taskId: z.string().trim().min(1).max(200).optional().describe("The task, for scope task or term task."),
      about: z.enum(ORDER_SUBJECTS).optional().describe("runtime for engine, model, effort or account: only a pointer, set the value with role_presets."),
    }).strict().optional().describe("Send it when the decision holds beyond this turn, so that the next seat starts with it. Words about the present work (\"quickly\", \"check everything\") have scope task."),
    ends: z.array(z.string().regex(/^(?:o_|note:)[a-f0-9]{12}$/)).min(1).max(40).optional().describe("Ids from related that the operator's words end: orders (o_…) and lines of the standing note (note:…). Without order, the words only lift them."),
  }).strict(),
  publish_prototype_review: prototypePublishSchema,
  resend_prototype_review_telegram: z.object({ clientRequestId: clientRequestIdSchema, reviewId: z.string().regex(/^pr_[a-f0-9]{7,32}$/i) }).strict(),
  read_prototype_review: z.object({ clientRequestId: clientRequestIdSchema.optional(), reviewId: z.string().regex(/^pr_[a-f0-9]{32}$/).optional(), taskId: z.string().min(1).optional() }).strict(),
  legatus_decide: z.object({
    clientRequestId: clientRequestIdSchema,
    reviewId: z.string().regex(/^pr_[a-f0-9]{32}$/),
    answers: z.array(z.object({ questionId: z.string().min(1).max(40), options: z.array(z.number().int().min(0).max(5)).min(1).max(6) }).strict()).min(1).max(7).optional(),
    skip: z.literal(true).optional(),
    ruleId: z.string().regex(/^r_[a-f0-9]{16}$/).optional(),
  }).strict().refine(value => (value.answers !== undefined) !== (value.skip === true), "provide either answers or skip:true"),
  request_secret: z.object({
    clientRequestId: clientRequestIdSchema,
    purpose: z.string().min(1).max(1200).optional().describe("What the secret is for, 1–300 characters, shown to the operator as your words. Required unless cancelRequestId."),
    destination: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("file"),
        path: z.string().min(1).max(4096).describe("Absolute path of the file to write; ~/ expands to the home directory."),
        replace: z.boolean().optional().describe("Replace an existing file; default false."),
        trailingNewline: z.boolean().optional().describe("End the file with one newline; default true."),
      }).strict(),
      z.object({
        kind: z.literal("env"),
        path: z.string().min(1).max(4096).describe("Absolute path of a .env, .env.<suffix> or <name>.env file; created when absent."),
        key: z.string().min(1).max(64).describe("Variable name, ^[A-Za-z_][A-Za-z0-9_]{0,63}$."),
      }).strict(),
    ]).optional().describe("Where the value is written. Required unless cancelRequestId."),
    format: z.enum(["line", "token"]).optional(),
    minLength: z.number().int().min(1).max(256).optional().describe("Minimum length in characters."),
    expiresInMinutes: z.number().int().min(5).max(10_080).optional().describe("Default 1440."),
    taskId: z.string().min(1).optional().describe("A task of your project the request names; a stage's own task is used when omitted."),
    cancelRequestId: z.string().regex(/^sr_[a-f0-9]{32}$/).optional().describe("Withdraw this pending request of yours; pass it with clientRequestId alone."),
  }).strict().refine(args => args.cancelRequestId !== undefined
    ? [args.purpose, args.destination, args.format, args.minLength, args.expiresInMinutes, args.taskId].every(value => value === undefined)
    : args.purpose !== undefined && args.destination !== undefined, "give purpose and destination, or cancelRequestId alone"),
  read_secret_request: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    requestId: z.string().regex(/^sr_[a-f0-9]{32}$/).optional(),
    state: z.enum(["pending", "writing", "entered", "cancelled", "expired"]).optional(),
    limit: z.number().int().min(1).max(20).optional(),
  }).strict().refine(args => args.requestId === undefined || (args.state === undefined && args.limit === undefined), "requestId reads one request; omit state and limit"),
  list_unknown_launch_claims: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    project: z.string().optional(),
    cursor: z.string().max(128).optional(),
    limit: z.number().int().min(1).max(25).optional(),
  }),
  spawn_agent: z.object({
    clientRequestId: clientRequestIdSchema,
    cwd: z.string().min(1).describe("Existing working directory for the new agent."),
    "prompt": z.string().describe("First instruction sent to the agent."),
    title: z.string().min(1).optional().describe("Semantic conversation title. When omitted, the server derives a short title from the prompt before launch admission."),
    /* Blank is refused HERE because nothing downstream refuses it: the spawn
       route reads a blank taskId as absent and admits the launch anyway — onto
       the tasks of whatever parent or reviewed conversation the call names, or
       onto a fresh placeholder card when it names none. Either way the
       outcome's card records nothing and the caller is told nothing, so the
       boundary is the only place that can answer. This dispatch reaches
       /api/spawn same-origin with the operator capability, so the route never
       infers the caller as parent; only body selectors set one. The
       create_pipeline half of this contract is refused by the engine, with its
       own named violation, so that schema leaves the entries to it. */
    taskId: z.string().refine((value) => value.trim().length > 0, { message: "taskId must name a board task; omit the field to launch without one" }).optional()
      .describe("Board task this agent works on (#1720). The launch joins that task when its receipt is reserved, and an id naming no task refuses the launch before any agent starts — a blank id is refused here, since the launch would otherwise read it as no task at all. The task must belong to the project resolved from cwd after project aliases are resolved; a task from another project is refused before any request is claimed or dispatched. Use a task on the target project's board, or omit taskId. Omitting it, the launch joins every task held by the parent this call names (parentConversationId, src or parent — this tool never infers one from the caller) and by the conversation it reviews; when the call names neither, or neither holds a task, it is given a named task of its own, which is a duplicate card. A reviewer that names a parent therefore joins that parent's card beside the reviewed work's, so pass taskId on reviewer spawns too — an explicit id wins over inheritance."),
    engine: z.enum(["claude", "codex", "copilot", "antigravity"]).optional()
      .describe("Agent CLI. copilot runs the GitHub Copilot CLI over ACP on the structured transport; antigravity runs the Antigravity CLI (`agy acp`) over ACP on the structured transport with models from `agy models` and effort low…max."),
    account: z.string().nullable().optional()
      .describe("Account this agent runs on, including role-preset spawns, or null to let the project's own selection choose. Honored only when the target project allows that account; an account outside the project's allowed set is refused with the allowed ones named. A project with no binding allows every account. The launch receipt records the account used."),
    model: z.string().optional(),
    effort: z.string().optional(),
    serviceTier: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional()
      .describe("Codex only: catalog tier id such as priority or ultrafast; refused if the model/account does not offer it. default or standard opts out of a role tier."),
    fast: z.boolean().optional().describe("Codex speed: true means priority; must agree with serviceTier when both are present."),
    role: z.enum(ROLE_IDS).optional(),
    confirm: z.string().optional()
      .describe('For deployer, must be "deploy": honoured only for the target project\'s designated orchestrator seat and the operator\'s own session. Other roles ignore this field.'),
    roleParams: z.record(z.string(), z.unknown()).optional()
      .describe("Role-specific parameters. Bounded integers accept numeric strings, clamp to their declared role bounds, and report the applied value in clamped."),
    reviews: z.string().optional(),
    parentConversationId: z.string().optional(),
    project: z.string().optional()
      .describe("Optional project key, display name or repository name, in any letter case with surrounding whitespace. Must agree with cwd; unknown, ambiguous or contradictory values refuse before claim or dispatch."),
    allowSubagents: z.boolean().optional(),
    crossProjectRequest: z.string().optional()
      .describe("Only for a designated orchestrator seat acting on ANOTHER project's board, which is refused by default: hand the work to that project's seat with send_message_to_orchestrator. When the operator explicitly asked you to act on that project directly, quote their request here."),
    notifyLauncher: z.boolean().optional()
      .describe("Default true: each time a turn of the new agent ends, you receive one message from it with its final message. false turns that off for this launch."),
    mcpServers: z.array(z.string().regex(/^[^\s\u0000-\u001f\u007f]{1,128}$/u))
      .optional()
      .describe("Per-spawn MCP server allowlist, resolved server-side. Only servers Delegatus may grant are accepted; any other name is refused outright, never silently trimmed. `viewer` is always included. The grant is then decided by the new session's origin — a delegated launch, which every role-preset spawn is, receives the Delegatus baseline whatever it lists here — so this can narrow the surface, never widen it."),
    images: z.array(z.unknown()).optional(),
    recoveryOnly: recoveryOnlySchema,
  }).passthrough(),
  send_message: z.object({
    clientRequestId: clientRequestIdSchema,
    urgent: z.boolean().optional().describe("Project seat only. For a stop or urgent instruction, request delivery during the current turn at the next supported boundary. Otherwise the message waits for the next turn."),
    conversationId: z.string().optional(),
    transcriptPath: z.string().optional(),
    text: z.string().min(1),
    recoveryOnly: recoveryOnlySchema,
  }).passthrough(),
  message_receipt: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    operationId: z.string().min(1).describe("The exact operationId returned by the send. Linked seatmsg_ operations end at the remote project seat."),
  }).passthrough(),
  create_task: z.object({
    accounting: taskDeclarationSchema.optional().describe("Freeze acceptance criteria, task class, original-task membership and defect correction link at creation. Unknown fields stay null."),
    progress: z.number().int().min(0).max(100).nullable().optional()
      .describe("Task progress estimate from 0 to 100; omitted or null leaves it absent on creation. On a finding match, omitted preserves it and null clears it. Time and reporter are server-derived. Maintain it whenever you update the task."),
    includeHints: z.boolean().optional().describe("true includes the static readMore hint; full:true also includes it."),
    clientRequestId: clientRequestIdSchema,
    full: z.unknown().optional().describe("true returns the full record; default answers omit large bodies and name the detail read."),
    findingKey: codePointText(200, 0, false, null).optional()
      .describe("Opaque finding identity, at most 200 Unicode code points (raw schema input), unique among this project's open tasks. A recurring create increments count and lastSeenAt, replaces note (omitted clears it), preserves text, and answers the existing id with matched:true. After Done a new task links through finding.previousTaskId. Local to this install; never synced."),
    note: normalizedUtf16Text(TASK_NOTE_LIMIT, value => value.replace(/\s+/g, " ").trim()).nullable().optional().describe("Current situation for a keyed finding, at most 280 UTF-16 code units after whitespace collapse; recommended target 220. Author and time are server-derived; omitted clears the previous note on a match."),
    project: z.string().min(1).describe("Known project key, display name or repository name; case and surrounding whitespace are ignored. Unknown or ambiguous names refuse immediately without waiting for a catalog scan."),
    crossProjectRequest: z.string().optional()
      .describe("Only for a designated orchestrator seat acting on ANOTHER project's board, which is refused by default: hand the work to that project's seat with send_message_to_orchestrator. When the operator explicitly asked you to act on that project directly, quote their request here."),
    text: z.string().min(1).describe("Hard maximum 6000 UTF-16 code units after task text normalization; recommended target 4500. The HUMAN part of the card: a title of 3 to 10 words on the first line, then at most a few plain sentences about the outcome. Agent context belongs in details."),
    status: z.unknown().optional().describe('Legacy "blocked" request to park the task. Use an operator hold naming the next action. Other holds keep the task in Inbox.'),
    hold: taskHoldInputSchema.optional(),
    steps: taskStepsInputSchema.optional(),
    details: normalizedUtf16Text(TASK_DETAILS_LIMIT, value => value.trim()).optional()
      .describe("Agent-facing context, kept off the human description (#1834): the prompt, the working notes, the ids, the rules, the state. Plain text, no markdown rendering, hard maximum 20000 UTF-16 code units after trimming (recommended target 15000), condensed to what an agent picking the task up actually needs. The card shows it behind one collapsed Details row; a blank value creates a task with no details."),
    placement: z.enum(["pinned", "unplaced"]).optional().describe("Omitted placement creates an unplaced task. Pinned requires pos; unplaced must omit pos."),
    pos: z.object({ x: z.number().finite(), y: z.number().finite() }).optional(),
    dueAt: z.string(),
    dueTz: z.string().optional(),
    attachments: z.array(z.unknown()).optional(),
    board: z.enum(["shown", "hidden"]).optional()
      .describe("Board membership of the new task's band (#1627). Omitted creates a task the board shows, and the per-project limit counts only those; hidden records the task off the board, which is how work is kept when the board is full. Either way the task keeps its row in the task list, and update_task moves it between the two."),
    /* Unknown, so the command clamps what the schema would refuse (#2102). */
    icon: z.unknown().optional()
      .describe("A lucide icon name for the card (#2102), kebab-case: bug, smartphone, rocket, search-check, shield. Bug and lucide:bug mean the same. A name lucide does not have, or a value that is no name, is stored as no icon and the answer carries a note."),
    /* Unknown too, so an unknown colour is clamped with a note like an icon. */
    color: z.unknown().optional()
      .describe(`Colour label for the card: none, ${TASK_COLORS.join(", ")}, picked by the rule in this tool's description. A value that is no colour is stored as no colour and the answer carries a note.`),
    priority: z.unknown().optional()
      .describe(`${TASK_PRIORITIES.join(", ")}; omitted is normal. Picked by the rule in this tool's description. A value that is no priority creates a normal task and the answer carries a note.`),
    machine: z.literal("here").optional()
      .describe("The machine that runs the task on a linked board; a new task always runs on the machine that creates it, so the only value is \"here\"."),
  }).passthrough(),
  update_task: z.object({
    accept: acceptTaskSchema.optional().describe("Record acceptance against creation criteria with evidence. Requires current expectedProject and expectedRevision. Done alone records no acceptance."),
    summary: taskSummaryInputSchema.nullable().optional().describe("The task's Summary panel: headline, two or three sentences, what is left. Replaces it; null clears it. Author and time are server-derived."),
    progress: z.number().int().min(0).max(100).nullable().optional()
      .describe("Task progress estimate from 0 to 100; null clears it, omitted preserves it. Use taskId; cannot combine with refine. Time and reporter are server-derived. Maintain it whenever you update the task."),
    includeHints: z.boolean().optional().describe("true includes the static readMore hint; full:true also includes it."),
    clientRequestId: clientRequestIdSchema,
    findingKey: codePointText(200, 0, false, null).nullable().optional()
      .describe("Set an opaque finding identity of at most 200 Unicode code points (raw schema input); null clears it and its occurrence metadata. Another open task holding it in this project refuses the update, including a reopen. Setting a new key starts count at one. Local to this install; never synced."),
    note: normalizedUtf16Text(TASK_NOTE_LIMIT, value => value.replace(/\s+/g, " ").trim()).nullable().optional().describe("Current situation for the operator, at most 280 UTF-16 code units after whitespace collapse; recommended target 220; replaces the note, null clears it. Author and updatedAt are server-derived."),
    full: z.unknown().optional().describe("true returns the full record; default answers omit large bodies and name the detail read."),
    taskId: entityIdSchema.optional().describe("Required for every update except refine; refine defaults to every pending task the calling conversation is linked to."),
    refine: z.object({ text: z.string().trim().min(1).max(600).describe("Short human title on the first line (3–10 words), then up to two concise sentences.") }).optional()
      .describe("Optional fallback naming for a legacy placeholder task your conversation is linked to, once. Replaying the same text returns the prior result; an already named task answers already-named and keeps its title."),
    expectedProject: z.string().min(1).optional().describe("Supply expectedProject and expectedRevision together whenever either is present, for hide/restoreHold, and for guarded pos/placement updates. Copy the current task project exactly; refresh both from get_task after a mismatch or assignment change."),
    expectedRevision: z.string().min(1).optional().describe("Supply together with expectedProject whenever either guard is present, and for hide/restoreHold or guarded pos/placement writes. Copy revision from get_task; refresh both guards after a mismatch or assignment change."),
    text: z.string().optional().describe("Hard maximum 6000 UTF-16 code units after task text normalization; recommended target 4500. The HUMAN part: a title of 3 to 10 words on the first line, then at most a few plain sentences about the outcome. Agent context does not belong here; pass it as details."),
    hold: taskHoldInputSchema.nullable().optional(),
    steps: taskStepsInputSchema.nullable().optional(),
    details: normalizedUtf16Text(TASK_DETAILS_LIMIT, value => value.trim()).nullable().optional()
      .describe("Hard maximum 20000 UTF-16 code units after trimming; recommended target 15000. Agent-facing context (#1834): a string sets or replaces it, null or an empty string clears it. Its own field, so an update carrying only details leaves text byte for byte and the reverse. Read the current value with get_task first, since list_tasks truncates it and a write replaces the whole field rather than appending. To change one line, send replaceLine, removeLine or appendLine instead."),
    replaceLine: z.object({
      prefix: z.string().min(1).optional().describe("Replace the one details line starting with this text (leading spaces ignored). More or fewer than one match is refused and nothing is stored."),
      index: z.number().int().min(0).optional().describe("Or the zero-based line number; given with prefix, that line must start with it."),
      text: z.string().describe("The new line."),
    }).optional().describe("Replace one line of the stored details without resending the rest."),
    removeLine: z.object({
      prefix: z.string().min(1).optional().describe("Remove the one details line starting with this text (leading spaces ignored)."),
      index: z.number().int().min(0).optional().describe("Or the zero-based line number; given with prefix, that line must start with it."),
    }).optional().describe("Remove one line of the stored details."),
    appendLine: z.string().min(1).optional()
      .describe("Append one line to the stored details. The resulting whole field must fit 20000 UTF-16 code units, including preserved indentation and trailing whitespace; recommended target 15000. Edits apply in the order replaceLine, removeLine, appendLine, atomically against the details stored at the write and under the details limit; not combined with details."),
    status: z.enum(["inbox", "assigned", "blocked", "done"]).optional(),
    placement: z.enum(["pinned", "unplaced"]).optional().describe("Pinned requires pos {x, y} when no position is stored; otherwise pos may be omitted and the stored position is kept. Unplaced removes pos. Placement updates require expectedProject and expectedRevision."),
    pos: z.object({ x: z.number().finite(), y: z.number().finite() }).optional().describe("Required for a first pin when no position is stored; omit to keep an existing position when pinning."),
    dueAt: z.string().nullable().optional(),
    dueTz: z.string().nullable().optional(),
    dueReason: utf16Text(200, 0, true).optional().describe("Reason for moving a passed due date to a later instant: 1 to 200 UTF-16 code units after trimming. Validated against the current task before admission."),
    dueStep: z.object({
      action: z.enum(TASK_DUE_STEP_ACTIONS),
      pipelineId: z.string().optional().describe("The pipeline the step is about: launched for launch, the one that will merge for merge."),
      pr: z.union([z.string(), z.number()]).optional().describe("The pull request a merge step names: #123, owner/repo#123 or its URL."),
    }).optional().describe("The concrete step a later date buys. Required from the third move of a task's date; a launch needs pipelineId, a merge needs pr or pipelineId, close states that you intend to close the task. Validated before admission; a pipeline id must name a live lane of this task's project."),
    board: z.enum(["shown", "hidden"]).optional()
      .describe("Board membership of this task's band (#1614). hidden takes the band off the board and shown puts it back; the task itself is never removed, keeps its row in the task list and every assignment, and either direction is one write. It governs EMPTY tasks only — a task holding a durable agent association draws its band whatever this says."),
    color: z.enum(["none", ...TASK_COLORS]).optional()
      .describe("Colour label shown on the task's kanban card (#1695). none clears it."),
    priority: z.enum(TASK_PRIORITIES).optional()
      .describe("How soon to take the task, picked by the rule in this tool's description; normal clears a high or low. Leaves updatedAt unchanged."),
    icon: z.unknown().optional()
      .describe("A lucide icon name for the card (#2102), read like create_task's icon; none, null or an empty string clears it. Leaves updatedAt unchanged."),
    attachLinks: z.union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))]).optional()
      .describe("PRs or issues to attach to the task's card by hand (#2059): \"#123\", \"123\", \"PR 123\", \"owner/repo#123\" or a github.com pull/issue URL, one or a list. A bare number means the task's repository. Attaching one already attached changes nothing. The card also shows every link its pipelines discover, so attach only what discovery cannot see. Leaves updatedAt unchanged."),
    detachLinks: z.union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))]).optional()
      .describe("PRs or issues to remove, in the same forms as attachLinks. Only links attached by hand are removed; a discovered one answers WORK_LINK_AUTO with its evidence."),
    linkKind: z.enum(["pr", "issue"]).optional().describe("Whether attachLinks names pull requests or issues, when the number alone leaves it open."),
    hide: z.boolean().optional()
      .describe("Hide (true) or show (false) the task's whole group on the kanban board (#1695). Requires expectedProject and expectedRevision. Nothing is stopped, sent or changed besides the hide: conversations keep running and pipelines keep their state. The group comes back by itself when something newer needs the operator (a decision request, a newly linked conversation, a pipeline newly waiting on a decision). The task holding the project's orchestrator seat conversation cannot be hidden (TASK_HIDE_PROTECTED)."),
  }).passthrough().superRefine((args, ctx) => {
    if (args.expectedProject !== undefined || args.expectedRevision !== undefined || args.hide !== undefined || args.restoreHold !== undefined || args.pos !== undefined || args.placement !== undefined) {
      for (const field of ["expectedProject", "expectedRevision"] as const) {
        if (typeof args[field] !== "string" || !args[field].trim()) ctx.addIssue({ code: "custom", path: [field], message: `${field} is required together with the other guard; copy both from get_task, then retry the corrected request` });
      }
    }
  }).meta({ dependentRequired: { expectedProject: ["expectedRevision"], expectedRevision: ["expectedProject"], hide: ["expectedProject", "expectedRevision"], restoreHold: ["expectedProject", "expectedRevision"], pos: ["expectedProject", "expectedRevision"], placement: ["expectedProject", "expectedRevision"] } }),
  create_pipeline: z.object({
    taskClass: declaredClassSchema.optional().describe("Class declared at creation: size and money/access/dataMigration flags. Unknown stays null; project is controller-derived."),
    clientRequestId: clientRequestIdSchema,
    recoveryOnly: recoveryOnlySchema,
    delivery: z.object({
      branch: z.string().startsWith("refs/heads/"),
      remote: z.string().optional(),
      pr: z.number().int().positive().optional(),
      prRepository: z.string().optional().describe("Only for a PR from a fork: the <owner>/<repo> the PR was opened in, which must be the checkout's GitHub origin, while remote names the fork."),
      rejectedHead: z.string().regex(/^[0-9a-f]{7,40}$/i).optional().describe("Commit SHA or unique local commit prefix (7+ hex)."),
      comparison: z.boolean().optional(),
    }).optional().describe("Delivery target, using the PR head repository remote and full branch. The canonical repository plus branch has one Delegatus publisher. A competing creation becomes an internal comparison lane and names its owner; host Git/gh tools remain unchanged."),
    task: z.string().min(1).describe("Board title for the pipeline, in the operator's language."),
    mergeHold: z.boolean().optional().describe("Keep the lane PR in draft and hold automatic merge until pipeline_action set-merge-hold releases it. Defaults to false."),
    prTitle: z.string().trim().min(1).max(120).regex(/^[^\r\n]+$/).optional().describe("English public PR title, separate from the board title. When omitted, derives an English title from the task or stage report."),
    taskIds: z.array(z.string()).optional()
      .describe("Board tasks this pipeline's work belongs to (#1720), recorded durably on the pipeline. EVERY stage launch — run, review-loop, retry, fail branch — reads this list at launch time and joins those tasks, so passing it in the create call is what keeps one product outcome on one card; a pipeline created without it is given a placeholder task of its own. Each id must name an existing task in the pipeline's project. pipeline_action \"link-task\" adds one afterwards, for the stages that have not started yet."),
    finishesTask: z.union([z.boolean(), z.array(z.string())]).optional()
      .describe("#2187: true marks every task in taskIds as one this pipeline finishes; a list marks those ids, and an id outside taskIds is dropped and named in the answer's finishesTaskDropped. Done waits for completion, any linked PR to merge even with automatic merging off, and every other started pipeline on the task to end. pipeline_action link-task with finishes changes it later."),
    spec: z.string().optional().describe("Acceptance criteria shared by every stage. Set latency and long-task bounds relative to base. Block at ≥2× base or when users would feel the change. Record smaller misses of absolute targets as PR notes."),
    inputContext: z.object({ taskDetails: z.string().optional(), handoffDigest: z.string().optional(),
      skillPaths: z.array(z.string()).optional() }).strict().optional()
      .describe("Source conversation handoff summary and repository-relative tracked skill paths for every stage. Cloud stages with a source conversation require handoffDigest; supply a summary, never a raw transcript."),
    crossProjectRequest: z.string().optional()
      .describe("Only for a designated orchestrator seat acting on ANOTHER project's board, which is refused by default: hand the work to that project's seat with send_message_to_orchestrator. When the operator explicitly asked you to act on that project directly, quote their request here."),
    repoDir: z.string().min(1).describe("Absolute path of the project folder. A safe new folder receives a local main repository and first commit before provisioning. Existing repositories keep their remotes."),
    project: z.string().optional().describe("Optional project key, display name or repository name, in any letter case with surrounding whitespace. Must agree with repoDir; unknown, ambiguous or contradictory values refuse before claim or dispatch."),
    baseBranch: z.string().optional().describe("Branch the worktree is based on. A draft (autoStart:false) given this without baseRef follows the branch: it is stored at the checkout's current origin/<baseBranch> and Start resolves the branch again."),
    baseRef: z.string().optional().describe("Commit the pipeline is pinned to — resolve the SHA yourself. A draft with baseBranch and baseRef stays pinned to it when it starts."),
    stages: z.array(pipelineStageSchema).describe(
      `Stage graph, 0–${MAX_PIPELINE_STAGES} stages (a started pipeline needs at least ${MIN_STARTED_PIPELINE_STAGES}). Stages run in the order the next edges chain them, not array order; every review-loop must be pass-reachable from a run stage.`,
    ),
    src: z.string().optional().describe("Optional for an authenticated exact caller generation; otherwise required. Creator transcript path (.jsonl) under the shared Claude transcript store or a Codex sessions root; a native ~/.claude/projects path is normalized to its shared-store mirror when that file exists."),
    autoStart: z.boolean().optional().describe("false creates a draft for the operator to start from the board."),
    requirePublicationRetryGrant: z.boolean().optional().describe("After publication fails, wait for a fresh owner publish decision for each retry."),
    publication: z.enum(["internal", "remote-branch"]).optional().describe("Omitted: publish when the owner delivery target has a remote, local-only when it has none. internal: never push while the lane runs. remote-branch: requires a remote, pushes every accepted revision and fences reviews on the delivery branch. Without baseRef, the controller fetches origin/<baseBranch> time-bounded, or resolves local <baseBranch> when origin is absent."),
  }).passthrough(),
  pipeline_action: z.object({
    mergeHold: z.boolean().optional().describe("Required for set-merge-hold. The lane creator, current project seat or operator can hold automatic readiness and merge (true) or resume normal readiness checks and the merge queue (false). Marking a PR ready on GitHub leaves the hold in place."),
    repeatReason: repeatReasonSchema.optional().describe("Why retry-stage or resolve-decision repeats the stage. Omitted stays unknown unless the controller knows the cause."),
    src: z.string().optional().describe("set-src: creator transcript path; required for this action."),
    overwrite: z.boolean().optional().describe("set-src: true authorizes replacing existing creator lineage; defaults to false."),
    stopNow: z.boolean().optional().describe("With pause, stop the current turn immediately. By default the turn finishes and the next stage waits for resume."),
    resumeCondition: pipelineResumeConditionSchema.optional().describe("pause: remind when this date arrives or fresh cached usage for the named account/window falls below belowPercent. Omit for a reminder after 24 hours. Reminders never resume a lane automatically."),
    remote: z.string().optional().describe("set-delivery-remote: configured Git remote name (default origin). Fills an empty delivery target after a remote is added; never redirects an existing target."),
    includeHints: z.boolean().optional().describe("true includes the static readMore hint; full:true also includes it."),
    clientRequestId: clientRequestIdSchema.describe("Stable operation key. resolve-decision requires 1–200 UTF-16 code units. Copy the exact key for uncertain execution and use identical arguments or its recovery read; never shorten a previously used key."),
    full: z.unknown().optional().describe("true returns the full record; default answers omit large bodies and name the detail read."),
    pipelineId: entityIdSchema,
    /* #774: was `z.string().min(1)` while the route admitted a fixed set. */
    action: z.enum(PIPELINE_ACTIONS).describe("resolve-decision: the pipeline creator answers a settled needs_decision question, reserving a fresh attempt of the same stage. A stage parked before it gave a verdict takes the answer in its own conversation. For an interrupted Claude Cloud submission that remains unknown, resolve-decision releases remote custody without starting work: the creator, current project seat or operator supplies answer explaining why proceeding is acceptable, plus the same guards. Then use retry-stage. The orphan may still execute, a cloud retry may duplicate it, and its old result is ignored. To continue locally, override-stage runtime=local followed by retry-stage also releases that custody. The same sequence abandons a Codex Cloud task that already has an id: its result is ignored and attempt N+1 starts on the new runtime. Requires answer, expectedStageId, expectedAttempt and expectedRevision from get_pipeline. Reuse clientRequestId only for the identical answer. continue-review: new addRounds grants are refused because the review budget is fixed after work starts. Previously accepted requests can replay their receipts without increasing the budget. accept-head (#2187): the creator or operator takes that unreviewed head as it is, and the lane follows the review stage's pass edge or completes. Available in needs_review and for a parked legacy terminal re-check. Requires expectedRevision from get_pipeline. retry-merge (#2187): a completed lane whose automatic merge stopped (merge.state blocked or cancelled) goes back into its repository's merge queue; refused while the project's merge setting is off. preview-legacy-review: read-only; answers how a legacy review-loop stage would convert into a reviewer run stage plus one fix stage, or every reason it cannot, with a recommended finite reviewLimit. convert-legacy-review: the creator or operator applies that conversion explicitly; requires expectedRevision, and stageId, reviewLimit and implementerStageId when the preview asks for them; reuse clientRequestId only to replay it. revert-legacy-review: restores the original definition while nothing has run under the conversion; requires stageId and expectedRevision."),
    stageId: z.string().min(1).optional().describe("The stage a graph edit, a legacy-review conversion or a retry-stage names. retry-stage: the stage the pipeline waits on, retried whatever ended its attempt; without launchId it is sent as expectedStageId with that stage's current attempt as expectedAttempt, so a stage or attempt that moved on is refused with STAGE_CHANGED."),
    stage: pipelineStageSchema.optional().describe("add-stage: the complete stage definition. Keeps next and onFail as supplied unless after explicitly selects a pass edge to insert into."),
    after: z.string().min(1).optional().describe("add-stage only: splice into this stage's pass edge. That stage points to the new stage, which inherits its former next; every other edge stays unchanged. Independent of index."),
    index: z.number().int().optional().describe("add-stage: insertion position in the displayed stage order. A nonempty draft refuses index 0 because its entry must stay first."),
    stageIds: z.array(z.string()).optional().describe("reorder-stage: stage ids in the new displayed order."),
    toIndex: z.number().int().optional().describe("reorder-stage: destination index."),
    expectedStageDigest: z.string().regex(/^[0-9a-f]{7,64}$/i).optional().describe("Graph edit guard from get_pipeline: the stage digest for override-stage and set-edge, or the graph digest for add-stage, remove-stage and reorder-stage."),
    edge: z.enum(["pass", "fail"]).optional().describe("set-edge: which successor to change."),
    to: z.string().nullable().optional().describe("set-edge: successor stage id, or null to clear the edge."),
    maxRounds: z.number().int().min(1).max(MAX_FAIL_EDGE_ROUNDS).optional().describe("set-edge fail edge: review budget, default 3. More than 3 requires an explicit value."),
    onExhausted: z.enum(PIPELINE_FAIL_EDGE_EXHAUSTIONS).optional().describe("set-edge fail edge: action when its review budget is spent."),
    role: pipelineStageSchema.shape.role.nullable().describe("override-stage: role reference, or null to clear it."),
    applyNow: z.boolean().optional().describe("override-stage: interrupt the running run stage and continue the SAME attempt on the new runtime."),
    runtime: pipelineStageSchema.shape.runtime.describe("override-stage: local, codex-cloud or claude-cloud, applied to the next attempt."),
    engine: pipelineStageSchema.shape.engine.describe("override-stage: runtime engine."),
    model: pipelineStageSchema.shape.model.describe("override-stage: runtime model, or null to inherit."),
    effort: pipelineStageSchema.shape.effort.describe("override-stage: reasoning effort, or null to inherit."),
    agentMemoryMaxBytes: agentMemoryMaxSchema,
    cloudLimitMinutes: cloudLimitMinutesSchema.describe("override-stage: the stage's cloud observation limit in minutes, applied from the next attempt; null returns to the default. retry-stage of a held task grants the stage's current limit."),
    serviceTier: pipelineStageSchema.shape.serviceTier.describe("override-stage: Codex tier, null to inherit; default or standard opts out."),
    access: pipelineStageSchema.shape.access.describe("override-stage: repository mutation policy."),
    account: pipelineStageSchema.shape.account.describe("override-stage: account pin, or null to clear it."),
    "prompt": z.string().optional().describe("override-stage: replacement prompt."),
    launchId: z.string().min(1).optional().describe("retry-stage only, optional, and only for an attempt whose launch failed: the launchId get_pipeline with stageId answers for it, sent with stageId. The engine then retries only a failed or conflicted launch receipt, so omit it for an agent that started and then failed or parked. A launch that is no longer the current attempt's is refused."),
    answer: utf16Text(12_000, 1).optional().describe("resolve-decision: complete answer, 1–12000 UTF-16 code units; recommended target 9000. Required with expectedStageId, positive expectedAttempt and expectedRevision."),
    addRounds: z.number().int().min(1).max(MAX_FAIL_EDGE_ROUNDS).optional().describe("Legacy continue-review field: new additional rounds are refused; retained only to replay an already accepted historical request"),
    reviewLimit: z.number().int().optional().describe("preview/convert-legacy-review only: the finite review count the converted reviewer gets, 1–9. It runs that many times when every review fails, the final review included; the default is the limit recorded on the stage's review flow, or 3 when none is recorded. More than 3 requires an explicit value."),
    implementerStageId: z.string().min(1).optional().describe("preview/convert-legacy-review only: the run stage whose role the fix stage copies, when more than one run passes into the review."),
    admitBeforeSetting: z.boolean().optional().describe("For retry-merge only. The project seat or operator may explicitly admit this completed PR from before merge was enabled. The setting must still be on and review requirements still apply."),
    reviewConversationId: z.string().min(1).optional().describe("For retry-merge by the project seat or operator on a completed lane. A separate reviewer must review the passed build conversation and end its terminal response with Reviewed head: <full SHA> followed by Verdict: pass on its own line."),
    expectedRevision: z.string().regex(/^[0-9a-f]{7,64}$/i).optional().describe("Copy revision from get_pipeline: 7–64 hex digits. Required for resolve-decision, accept-head, legacy conversion/revert and publish with prSummary. Graph edits use expectedStageDigest instead."),
    expectedStageId: z.string().min(1).optional().describe("Required for resolve-decision: copy the current stage id from get_pipeline, together with positive expectedAttempt and expectedRevision."),
    expectedAttempt: z.number().int().nonnegative().optional().describe("With expectedStageId, or with override-stage applyNow: the attempt number the caller saw. resolve-decision requires a positive integer; never guess it."),
    expectedConversationId: z.string().min(1).optional().describe("override-stage applyNow only: the conversation the caller saw running the attempt; another one is refused with STAGE_CHANGED."),
    expectedOwner: z.string().optional(),
    expectedEpoch: z.number().int().positive().optional(),
    reason: z.string().optional(),
    prSummary: z.string().trim().min(1).max(2000).optional().describe("publish: the pipeline creator, current project seat or operator can replace the PR body summary of a privacy-parked passed stage. Requires expectedRevision from get_pipeline. Omit acceptedSha. The controller checks the same published head and applies the publication privacy gate before any PR write."),
    publicationRetryChallenge: z.string().regex(/^[0-9a-f]{64}$/).optional().describe("publish: copy the current get_pipeline publicationRetryChallenge and supply full acceptedSha to authorize one gated retry."),
    acceptedSha: z.string().regex(/^[0-9a-f]{7,40}$/i).optional().describe("skip-stage: supply the full 40-character commit SHA. The controller accepts it only on the clean lane checkout at that commit or by fast-forward. If needed it fetches the owned delivery branch. Poll get_pipeline remoteCheck for the result. Omit to use the current checkout under the original skip rules. publish: requires a delivery remote. With none, add a remote and run set-delivery-remote first. Exact SHA to publish. A parked passed stage in committing can accept a moved head only when its worktree is clean, HEAD equals this SHA, its previously passed commit is an ancestor and all added work is verified clean integration of origin's configured main branch. Additional lane work or merge resolutions require a fresh review. A running merge stage (its own conversation, the lane's creator, its project's seat or the operator) can publish the same way while it runs: the clean worktree HEAD must descend from the published head and add only conflict-free merges of the delivery remote's main, read fresh from the remote; the controller pushes it through the repository's pre-push and the stage keeps running. get_pipeline publicationCheck shows the result. A lane parked on a read-write stage attempt that did not pass (for example a Cloud builder that ended partial) also accepts its clean committed worktree HEAD here, from the lane's creator, its project's seat or the operator: it publishes that head so the next Cloud retry can start from it, never counts it as passed or reviewed, and keeps the accepted head and the attempt's verdict; run retry-stage after the publication settles (it is refused before that). It answers 409 while that attempt still holds its Cloud task or a submission with an unknown outcome, and the refusal names the way on. A known task: run retry-stage first, so the original task is collected; after an override-stage to another runtime that retry abandons the task instead, so return the stage to its original runtime before collecting. A Codex Cloud submission without a task id cannot be collected or retried: look for it in Codex Cloud, then leave the stage with skip-stage or close. A stage parked because its commit custody was refused (stateDetail starting «settling the stage push:» or «stage push refused:») instead accepts its reviewed clean HEAD in place, from the lane's creator, its project's seat or the operator, with no integration proof, once the stage's turn has ended. That HEAD may replace commits the stage amended or rebased before they were published; it must keep every commit already on the delivery branch. Preserves pass and reviewed provenance, updates lastPassedCommit and advances automatically after publication. Omit to retry its existing accepted commit, including a settled failed publication; no takeover is needed. Deferred skip-stage, review retry-stage and takeover are refused when the serving controller cannot handle them."),
    link: z.union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))]).optional()
      .describe("attach-link and detach-link (#2059): a PR or issue as \"#123\", \"123\", \"PR 123\", \"owner/repo#123\" or a github.com URL, or a list. A bare number means the pipeline's delivery repository. Attach what discovery cannot see: the pipeline's lane and delivery branches, its delivery.pr and the PR its stages reported are found without it. Allowed in every state; detach removes only links attached by hand. The answer carries workLinks, the resolved links."),
    part: z.boolean().optional().describe("attach-link only. True marks partial issue delivery. False authorizes closure when the lane lands. Omission preserves the stored intent."),
    kind: z.enum(["pr", "issue"]).optional().describe("attach-link only: whether link names a pull request or an issue, when the number alone leaves it open."),
    taskId: z.string().min(1).optional().describe("link-task and unlink-task: the board task. unlink-task also clears finishes for it."),
    finishes: z.boolean().optional().describe("link-task only (#2187): whether this pipeline finishes the task. An upsert: on a task already linked it only sets or clears the flag; absent leaves it as it is. Done waits for completion, any linked PR to merge even with automatic merging off, and every other started pipeline on the task to end."),
  }).passthrough().superRefine((args, ctx) => {
    if (args.action === "set-merge-hold" && args.mergeHold === undefined) {
      ctx.addIssue({ code: "custom", path: ["mergeHold"], message: "set-merge-hold requires mergeHold" });
    }
    if (args.action !== "resolve-decision") return;
    for (const field of ["answer", "expectedStageId", "expectedRevision"] as const) {
      if (typeof args[field] !== "string" || !args[field].trim()) ctx.addIssue({ code: "custom", path: [field], message: `resolve-decision requires ${field}; read get_pipeline and retry the corrected request` });
    }
    if (!Number.isSafeInteger(args.expectedAttempt) || (args.expectedAttempt ?? 0) < 1) ctx.addIssue({ code: "custom", path: ["expectedAttempt"], message: "resolve-decision requires positive expectedAttempt from get_pipeline" });
    if (args.clientRequestId.length > 200) ctx.addIssue({ code: "custom", path: ["clientRequestId"], message: textLengthError("clientRequestId", args.clientRequestId.length, 200, "UTF-16 code units") });
  }).meta({ allOf: [
    { if: { properties: { action: { const: "set-merge-hold" } }, required: ["action"] }, then: { required: ["mergeHold"] } },
    { if: { properties: { action: { const: "resolve-decision" } }, required: ["action"] }, then: { required: ["answer", "expectedStageId", "expectedAttempt", "expectedRevision"], properties: { expectedAttempt: { minimum: 1 }, clientRequestId: { maxLength: 200, "x-length-unit": "UTF-16 code units" } } } }] }),
  recorded_check: recordedCheckInput.extend({ clientRequestId: clientRequestIdSchema }).strict(),
  stage_report: z.object({
    frames: renderedFrames.optional().describe("On a pass that checked rendered screens: the final screenshots you looked at, for the pull request. Path relative to LLV_EVIDENCE_DIR, SHA-256 of the file, viewport width in pixels, language and theme. Optional: a pass without frames stands."),
    result: storedUtf16Text(MAX_STAGE_RESULT_CHARS, 0, collapseSpaces, "whitespace collapse and trimming").optional().describe("One line for the task's timeline: what this stage concluded, in the operator's language. Raw maximum 160 Unicode code points; after whitespace collapse and trimming, hard maximum 160 UTF-16 code units. Recommended target 120 normalized units."),
    taskSummary: taskSummaryInputSchema.optional().describe("For a stage that can finish its lane: the task as it now stands, for the person returning to it. Applied to the lane's tasks when the lane completes on this pass."),
    clientRequestId: clientRequestIdSchema,
    verdict: z.enum(["pass", "fail", "needs_decision"])
      .describe("pass when the stage's contract is complete, notes that block nothing going in the summary. fail when the work is not done: for a review, the findings that stand; for any other stage, what stopped it. needs_decision when only the operator can unblock the stage, with the question in the summary and no findings."),
    findings: z.array(z.object({
      severity: z.enum(STAGE_FINDING_SEVERITIES).describe("P0 highest, P3 lowest. Findings are ranked by it."),
      text: storedUtf16Text(MAX_STAGE_FINDING_CHARS - 5, 1, value => value.trim(), "trimming").describe(
        `What is wrong and where (file:line, or the surface and viewport), how to show it fails, the fix intent and its acceptance. Claim no head, pull request or declared output: the server reads that provenance itself. A finding is recorded in its rendered form "P1 — text", so raw text is limited to ${MAX_STAGE_FINDING_CHARS - 5} Unicode code points and trimmed text to ${MAX_STAGE_FINDING_CHARS - 5} UTF-16 code units to preserve it in the ${MAX_STAGE_FINDING_CHARS}-unit record. Recommended target 1500.`,
      ),
    })).max(MAX_STAGE_REPORT_FINDINGS, { error: issue => `findings must hold at most ${MAX_STAGE_REPORT_FINDINGS} entries; actual count is ${Array.isArray(issue.input) ? issue.input.length : 0}` }).optional()
      .describe("Unresolved work, ranked. Empty or omitted for pass, which cannot carry findings, and for needs_decision, whose findings would send a stage with a fail edge to its fix stage."),
    blocked: z.boolean().optional()
      .describe("Set true only when the fixer cannot proceed: cannot build, cannot run required checks, or a handed finding is impossible within the specification. Requires verdict fail and blockedReason; parks the fix stage even with a new committed head."),
    blockedReason: utf16Text(MAX_STAGE_REPORT_SUMMARY_CHARS, 1, true).optional()
      .describe("Hard maximum 2000 UTF-16 code units after trimming; recommended target 1500. Required reason when blocked:true. Retained independently of prose and output truncation; requires blocked:true."),
    summary: storedUtf16Text(MAX_STAGE_REPORT_SUMMARY_CHARS, 0, value => value.trim(), "trimming").optional()
      .describe("Raw maximum 2000 Unicode code points; trimmed hard maximum 2000 UTF-16 code units. Recommended target 1500 normalized units. What was done, in a few sentences, with any notes that block nothing; for needs_decision, the question, the options and your recommendation. Shown on the card and relayed to the next stage."),
    stageId: z.string().min(1).optional()
      .describe("Only when this conversation holds more than one live stage; the refusal lists them."),
  }).passthrough(),
  curate_rules: z.object({
    clientRequestId: clientRequestIdSchema,
    action: z.enum(["read", "apply"]),
    scope: z.string().min(1).max(512).optional(), cursor: z.string().max(2048).optional(),
    scopes: z.array(z.object({ scope: z.string().min(1).max(512), revision: z.number().int().nonnegative(), order: z.array(z.string().min(1).max(128)).max(curatorScopeCapacity) }).strict()).min(1).max(64).optional(),
    rewrite: z.array(z.object({ id: z.string(), rule: lessonTextSchema(RULE_MIN_CHARS, RULE_MAX_CHARS), why: lessonTextSchema(1, WHY_MAX_CHARS).optional(), note: utf16Text(1000, 1, true) }).strict()).max(512).optional(),
    merge: z.array(z.object({ into: z.string(), from: z.array(z.string()).min(1).max(512), rule: lessonTextSchema(RULE_MIN_CHARS, RULE_MAX_CHARS), why: lessonTextSchema(1, WHY_MAX_CHARS).optional(), note: utf16Text(1000, 1, true),
      situations: z.array(z.object({ id: z.string(), text: lessonTextSchema(1, RULE_MAX_CHARS) }).strict()).min(2).max(16).optional() }).strict()).max(512).optional(),
    move: z.array(z.object({ id: z.string(), to: z.string(), note: utf16Text(1000, 1, true) }).strict()).max(512).optional(),
    split: z.array(z.object({ id: z.string(), parts: z.array(z.object({ to: z.string(), rule: lessonTextSchema(RULE_MIN_CHARS, RULE_MAX_CHARS), why: lessonTextSchema(1, WHY_MAX_CHARS).optional() }).strict()).min(2).max(16), note: utf16Text(1000, 1, true) }).strict()).max(512).optional(),
    archive: curatorArchiveSchema,
    reviewArchive: curatorArchiveSchema,
    adopt: z.array(z.object({ candidate: z.string(), occurrences: z.array(z.string()).min(1).max(512), parts: z.array(z.object({ to: z.string(), rule: lessonTextSchema(RULE_MIN_CHARS, RULE_MAX_CHARS), why: lessonTextSchema(1, WHY_MAX_CHARS) }).strict()).min(1).max(16), note: utf16Text(1000, 1, true) }).strict()).max(40).optional(),
    adoptDecision: z.array(z.object({
      evidence: z.string().regex(/^r_[a-f0-9]{16}$/), quote: z.string().max(800).optional(),
      to: z.string().min(1).max(512), rule: lessonTextSchema(RULE_MIN_CHARS, RULE_MAX_CHARS),
      why: lessonTextSchema(1, WHY_MAX_CHARS), note: utf16Text(1000, 1, true),
    }).strict()).max(50).optional(),
    drop: z.array(z.object({ candidate: z.string(), occurrences: z.array(z.string()).min(1).max(512), reason: z.enum(["task-specific", "stale", "in-code", "in-instructions", "no-reader", "contradicted", "duplicate"]), where: z.string().max(512).optional(), note: utf16Text(1000, 1, true), forRoom: z.boolean().optional() }).strict()).max(40).optional(),
    defer: z.array(z.object({ candidate: z.string(), occurrences: z.array(z.string()).min(1).max(512) }).strict()).max(40).optional(),
    restore: z.array(z.string()).max(512).optional(),
    layer: z.array(z.object({ id: z.string().min(1).max(128), layer: z.enum(RULE_LAYERS), parent: z.string().min(1).max(128).optional() }).strict()).max(curatorScopeCapacity).optional(),
    problem: z.array(z.object({ id: z.string(), statement: lessonTextSchema(1, PROBLEM_MAX_CHARS), evidence: lessonTextSchema(1, PROBLEM_EVIDENCE_MAX_CHARS), note: utf16Text(1000, 1, true) }).strict()).max(512).optional(),
    temporary: z.array(z.object({ id: z.string(), until: z.string().datetime({ offset: true }), covers: z.array(z.string()).max(16).optional(), note: utf16Text(1000, 1, true) }).strict()).max(64).optional(),
    link: z.array(z.object({ ids: z.array(z.string()).length(2), note: utf16Text(1000, 1, true) }).strict()).max(64).optional(),
    conflict: z.array(z.object({ ids: z.array(z.string()).length(2), statement: lessonTextSchema(1, PROBLEM_MAX_CHARS).optional(), evidence: lessonTextSchema(1, PROBLEM_EVIDENCE_MAX_CHARS).optional(), stricter: z.string().optional(), note: utf16Text(1000, 1, true) }).strict()).max(64).optional(),
  }).strict().refine(args => args.action === "read" ? ![args.scopes, args.rewrite, args.merge, args.move, args.split, args.archive, args.reviewArchive, args.restore, args.layer, args.problem, args.adopt, args.adoptDecision, args.drop, args.defer, args.temporary, args.link, args.conflict].some(value => value !== undefined) : !!args.scopes && args.scope === undefined && args.cursor === undefined, "read takes scope/cursor; apply takes scopes and editorial operations"),
  leave_lesson: z.object({
    clientRequestId: clientRequestIdSchema,
    correction: z.literal(true).optional().describe("A same-turn operator correction lesson, independent of the closing stage request."),
    applied: z.array(z.string().regex(/^r_[a-f0-9]{16}$/)).max(5).optional().describe("Delivered rule ids that changed what this stage did."),
    repeated: z.array(z.string().regex(/^r_[a-f0-9]{16}$/)).max(5).optional().describe("Ids of delivered checks for an already known error that occurred again on this task."),
    misled: z.array(z.string().regex(/^r_[a-f0-9]{16}$/)).max(5).optional().describe("Delivered rule ids that were wrong or stale."),
    lesson: z.object({
      scope: z.enum(["role", "project", "machine"]).describe("The narrowest true level: this role here, every role here, or every role in every project."),
      role: z.enum(ROLE_IDS).optional().describe("With scope role only: another role that acts on this rule. Omit when unused; null is invalid."),
      rule: lessonTextSchema(RULE_MIN_CHARS, RULE_MAX_CHARS).describe("An imperative rule useful on a different task; no task identifiers. 20–300 normalized Unicode code points and at least 16 letters or digits after NFKC matching normalization. Recommended target 240; hard maximum 300."),
      why: lessonTextSchema(1, WHY_MAX_CHARS).describe("One line of provenance, kept out of startup instructions: 1–160 normalized Unicode code points, at least 16 letters or digits after NFKC matching normalization. Recommended target 120; hard maximum 160."),
      replaces: z.string().trim().min(1).max(128).optional().describe("The exact id of an active rule of the same scope that this lesson contradicts and takes over from. It stops being delivered from the next start, stays in the archive linked to this lesson, and the operator can restore it."),
      until: z.string().datetime({ offset: true }).optional().describe("When this rule stops applying, as an ISO date and time with an offset. With replaces, the older rule stays active and is delivered again after this moment."),
    }).strict().optional(),
    replace: z.object({
      id: z.string().trim().min(1).max(128).describe("The rule that holds: a lesson this conversation saved. A project seat may name any rule it may write."),
      replaces: z.string().trim().min(1).max(128).describe("The older active rule of the same scope that it takes over from."),
    }).strict().optional().describe("Links a lesson already saved to the older rule it replaces, after the answer listed the closest rules. Needs no open lesson request; a role outside a pipeline adds correction:true."),
    rewrite: z.object({
      id: z.string().trim().min(1).max(128).describe("An active rule this stage reads; its id and scope stay. 1–128 Unicode code points after trimming. Copy the exact id; never shorten it."),
      rule: lessonTextSchema(RULE_MIN_CHARS, RULE_MAX_CHARS),
      why: lessonTextSchema(1, WHY_MAX_CHARS),
    }).strict().optional(),
    problem: z.object({ statement: lessonTextSchema(1, PROBLEM_MAX_CHARS), evidence: lessonTextSchema(1, PROBLEM_EVIDENCE_MAX_CHARS) }).strict().optional().describe("Observed project defect or mismatch with evidence, for the designated seat to decide and ask the operator."),
    operatorQuote: lessonTextSchema(1, OPERATOR_QUOTE_MAX_CHARS).optional().describe(`A project seat's rewrite, replace, or lesson with replaces only: the operator's own words, copied exactly from their message to this seat, that ask for this change. Lets the seat amend or replace guidance only the operator could change; the rule records the quote and the message. At least ${OPERATOR_QUOTE_MIN_CHARS} letters or digits, at most ${OPERATOR_QUOTE_MAX_CHARS} normalized Unicode code points.`),
    none: lessonTextSchema(1, WHY_MAX_CHARS).optional().describe("One reason a new rule or rewrite would add no useful check. A fix may only need an existing instruction to be followed. 1–160 normalized Unicode code points; recommended target 120."),
  }).strict().refine(args => [args.none, args.rewrite, args.lesson, args.problem, args.replace].filter(value => value !== undefined).length === 1, "give exactly one of none, rewrite, lesson, problem or replace").refine(args => !args.correction || ((args.lesson !== undefined || args.replace !== undefined) && args.applied === undefined && args.misled === undefined && args.repeated === undefined), "a correction requires lesson without delivery measurements").refine(args => args.operatorQuote === undefined || args.rewrite !== undefined || args.replace !== undefined || args.lesson?.replaces !== undefined, "operatorQuote goes only with rewrite, replace, or a lesson with replaces"),
  link_task_to_pipeline: z.object({
    includeHints: z.boolean().optional().describe("true includes the static readMore hint; full:true also includes it."),
    clientRequestId: clientRequestIdSchema,
    full: z.unknown().optional().describe("true returns the full record; default answers omit large bodies and name the detail read."),
    taskId: entityIdSchema,
    pipelineId: entityIdSchema,
  }).passthrough(),
  list_conversations: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    full: z.unknown().optional().describe("true returns the full record; default answers omit large bodies and name the detail read."),
    project: z.string().optional(),
    query: z.string().optional(),
    cursor: z.string().optional().describe("Opaque nextCursor from the previous page; pass the same project/query."),
    compact: z.unknown().optional().describe("Compact titles by default; false retains the full title."),
    limit: boundedNumericInput("list_conversations", "limit"),
  }).passthrough(),
  search_transcripts: z.object({
    full: z.boolean().optional().describe("true includes static tokenizer and fieldsSearched statistics; index counts are always returned."),
    clientRequestId: clientRequestIdSchema.optional(),
    query: z.string().trim().min(1).describe("Terms to match in indexed user and assistant message bodies."),
    project: z.string().trim().min(1).optional().describe("Project key, repository name, or path. Unknown or ambiguous values search every project and report the fallback."),
    order: z.enum(["relevance", "newest"]).optional().describe("relevance (default): rank conversations by coverage, with linked fragments. newest: messages newest first, every unit required."),
    cursor: z.string().min(1).optional().describe("Opaque cursor returned by the preceding page for this query and project."),
    limit: boundedNumericInput("search_transcripts", "limit").describe("Integer 1..100; default 6 conversations for relevance, 20 messages for newest. Numeric strings coerce and out-of-range values clamp."),
  }).passthrough(),
  backfill_worktree_projects: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    dryRun: z.boolean().optional().describe("Defaults to true. Set false only for an explicit operator-requested recovery."),
    project: z.string().regex(/^(repo|dir)-[0-9a-f]{7,32}$/i).optional(),
  }).passthrough(),
  search_memory: z.object({
    clientRequestId: clientRequestIdSchema.max(256, "clientRequestId must be at most 256 characters for the bounded memory response"),
    query: z.string().trim().min(1).max(2000).optional().describe("Terms to match in the shared memory index. Supply query or id."),
    id: z.string().regex(/^(?:m_[a-zA-Z0-9_]+|r_[a-fA-F0-9]{16})$/).max(64).optional().describe("Open one memory or active role-rule search hit by its exact id and record its opened outcome in the local ledger."),
    project: z.string().trim().min(1).max(256).optional().describe("Canonical project key; includes that project's entries and global entries. Omit for cross-project search."),
    kind: z.enum(MEMORY_KINDS).optional(),
    limit: boundedNumericInput("search_memory", "limit"),
  }).passthrough(),
  get_conversation: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    conversationId: z.string().optional(),
    transcriptPath: z.string().optional(),
    maxRecords: boundedNumericInput("get_conversation", "maxRecords"),
    maxChars: boundedNumericInput("get_conversation", "maxChars")
      .describe("Characters retained per record or raw tail line after secret redaction. Integer 1..16000; default 4000 for messages and tail lines, 1000 for tools."),
    full: z.boolean().optional().describe("true returns complete record texts and tail lines with no answer budget."),
    selectedContext: selectedContextSchema,
    tailLines: boundedNumericInput("get_conversation", "tailLines")
      .describe("Read this many trailing transcript lines instead of the scanned summary. Use conversationId or selectedContext for the bounded identity path, or transcriptPath for the validated pinned reader; all alternatives keep answering while corpus scans are degraded."),
  }).passthrough(),
  conversation_deliverability: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    conversationId: z.string().min(1).optional(),
    transcriptPath: z.string().min(1).optional(),
  }).passthrough(),
  conversation_messages: z.object({
    full: z.boolean().optional().describe("true includes diagnostic metadata."),
    includeMetadata: z.boolean().optional().describe("true includes transcriptPath, engine, lastRecordAt and scanned. Capped scan evidence is always returned."),
    clientRequestId: clientRequestIdSchema.optional(),
    conversationId: z.string().min(1).optional()
      .describe("Durable Delegatus conversation id. Supply this, transcriptPath, or selectedContext."),
    transcriptPath: z.string().min(1).optional()
      .describe("Transcript under a registered scanner root. Supply this, conversationId, or selectedContext."),
    selectedContext: selectedContextSchema,
    kinds: z.array(z.enum(["message", "reasoning", "tool_call", "tool_result", "trace"])).min(1).optional()
      .describe("Record kinds to return: message, reasoning, tool_call, tool_result, trace. Defaults to message; duplicates are ignored."),
    roles: z.array(z.enum(["user", "assistant", "system", "tool"])).min(1).optional()
      .describe("Record roles to return: user, assistant, system, tool. Defaults to all four; duplicates are ignored."),
    since: z.string().min(1).optional()
      .describe("Inclusive ISO-8601 timestamp lower bound with Z or a numeric offset."),
    limit: boundedNumericInput("conversation_messages", "limit")
      .describe("Newest-first records per page. Integer 1..200, default 20; numeric strings coerce and out-of-range values clamp."),
    maxChars: boundedNumericInput("conversation_messages", "maxChars")
      .describe("Characters retained per record after secret redaction. Integer 1..16000, default 4000; truncated is true when text was cut."),
    cursor: z.string().min(1).optional()
      .describe("Opaque cursor from the preceding page. Pass it unchanged with an omitted or fresh clientRequestId for the next-older page while hasMore is true."),
  }).passthrough(),
  close_deployment_work: z.object({
    clientRequestId: clientRequestIdSchema,
    deploymentId: entityIdSchema,
    rowId: z.string().regex(/^work_[a-f0-9]{32}$/),
    reason: z.string().trim().min(1).max(500),
  }),
  deploy_exact_sha: z.object({
    clientRequestId: clientRequestIdSchema,
    /* #795: authority is the caller's server-attributed designated-seat
       identity; the arguments carry only WHAT ships, never a proof. */
    revision: z.string().regex(/^[0-9a-f]{7,40}$/i).describe("Commit SHA or unique tracked-branch prefix (7+ hex); never a branch name."),
  }).passthrough(),
  get_pipeline: z.object({
    full: z.boolean().optional().describe("true returns the complete pipeline, including prompts, transcripts, delivery and work links."),
    publicationRetrySha: z.string().regex(/^[0-9a-f]{40}$/).optional().describe("Request publicationRetryChallenge for this exact clean HEAD on the current attempt, including a merged or new continuation. Supply the same full SHA as acceptedSha on publish."),
    clientRequestId: clientRequestIdSchema.optional(),
    pipelineId: entityIdSchema,
    stageId: z.string().min(1).optional()
      .describe("Answer only this stage and one of its attempts: verdict, findings, summary, conversation, error. No prompts or transcripts."),
    attempt: z.number().int().positive().optional()
      .describe("With stageId: the attempt number to read. Defaults to the stage's latest attempt."),
    compact: z.boolean().optional()
      .describe("Compact by default: the list_pipelines row plus revision, stageDigests and graphDigest; false restores the full record."),
  }).passthrough(),
  board_snapshot: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    project: z.string().optional(),
    activity: z.enum(["live", "stalled", "recent", "idle"]).optional(),
    liveOnly: z.boolean().optional(),
    limit: boundedNumericInput("board_snapshot", "limit"),
  }).passthrough(),
  list_pipelines: z.object({
    statusOnly: z.boolean().optional().describe("true omits per-stage cards from compact rows; full:true and compact:false retain their detailed views."),
    includeHints: z.boolean().optional().describe("true includes the static readMore hint; full:true also includes it."),
    clientRequestId: clientRequestIdSchema.optional(),
    full: z.unknown().optional().describe("true returns the full record; default answers omit large bodies and name the detail read."),
    project: z.string().optional().describe("Project key, display name or repository folder, case-insensitive. Omission uses the designated seat or workspace project; unrestricted readers retain all projects."),
    state: z.unknown().optional()
      .describe("A pipeline state or array of states; open includes every state except completed and closed. Unknown values are ignored."),
    includeClosed: z.boolean().optional().describe("Include closed and hidden records. Defaults to true for explicit ids and false for general lists."),
    limit: boundedNumericInput("list_pipelines", "limit"),
    compact: z.boolean().optional()
      .describe("Compact by default; false restores the previous board-card projection. Each row is id, task (first line), state, cursor, stateDetail and per stage {id, latestAttempt: {n, state, verdict}}."),
    cursor: z.unknown().optional().describe("Pass nextCursor unchanged with the same filters and a fresh clientRequestId. Invalid cursors restart with cursorReset:true."),
    ids: z.unknown().optional().describe("Only these durable ids (array or comma-separated string), including archived records. Unknown ids match no records."),
    query: z.string().optional().describe("Case-insensitive text query, or whole PR reference (2800, #2800, PR 2800, pull request 2800). PR references match stored links and linked pipelines on tasks. A designated seat reads only its own project; omission uses its designation."),
    updatedSince: z.unknown().optional().describe("Inclusive ISO timestamp. Invalid timestamps are ignored. Tasks use updatedAt; pipelines use createdAt."),
  }).passthrough(),
  conversation_action: z.object({
    clientRequestId: clientRequestIdSchema,
    serviceTier: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional().describe("Codex catalog tier id; default selects Standard."),
    conversationId: z.string().optional()
      .describe("Durable Delegatus conversation id. Archive and unarchive actions expand it to every registered generation path."),
    transcriptPath: z.string().optional()
      .describe("Exact transcript or spawn:<launchId> board path. Archive and unarchive actions preserve it and add every generation of the resolved conversation."),
    selectedContext: selectedContextSchema,
    targets: z.array(conversationArchiveTargetSchema).min(1).max(100).optional()
      .describe("Archive/unarchive list form. Cannot be combined with the single-target fields."),
    action: z.enum(["interrupt", "kill", "resume", "compact", "permission", "answer", "speed", "archive", "unarchive"]),
    decision: z.enum(["allow", "deny"]).optional()
      .describe("permission only: allow once or deny the structured host's pending tool permission request."),
    requestId: z.string().optional()
      .describe("permission: the request to answer, when the conversation holds more than one; defaults to the oldest. answer: the pending question or plan's reason id, required."),
    answers: z.array(z.union([z.number().int(), z.array(z.number().int())])).optional()
      .describe("answer only, for a question: one entry per question, the chosen option number counted from 1, or a list of them where the question takes several."),
    text: z.string().optional()
      .describe("answer only: a free answer to a single question instead of its options."),
    approve: z.boolean().optional()
      .describe("answer only, for a plan: approve it, or reject it."),
    message: z.string().optional()
      .describe("answer only, for a rejected plan: what the agent is told."),
  }).passthrough(),
  /* #774: these nested objects were `z.record(z.string(), z.unknown())`, so the
     published schema said "any object" while `validateSnapshotRequest` admitted
     an exact key set — 119 calls in ten days were rejected for a guessed key the
     caller had no way to look up. `.strict()` keeps an unknown key a loud
     rejection; plain `z.object` would silently strip it, which trades a wrong
     answer for a wasted round trip. */
  operator_snapshot: z.object({
    clientRequestId: clientRequestIdSchema,
    schemaVersion: z.literal(1).optional(),
    view: z.object({
      id: snapshotStringSchema.optional(),
      deviceId: snapshotStringSchema.optional(),
      resolution: z.enum(VIEW_RESOLUTIONS).optional(),
    }).strict().optional(),
    scope: snapshotScopeSchema.optional(),
    text: z.object({
      include: z.boolean().optional(),
      lastMessages: boundedNumericInput("operator_snapshot", "text.lastMessages"),
      maxCharsPerConversation: boundedNumericInput("operator_snapshot", "text.maxCharsPerConversation"),
    }).strict().optional(),
    caller: z.object({
      pid: z.number().int().min(1).optional(),
      transcriptPath: snapshotStringSchema.optional(),
    }).strict().optional(),
  }).strict(),
  list_tasks: z.object({
    includeHints: z.boolean().optional().describe("true includes the static readMore hint; full:true also includes it."),
    clientRequestId: clientRequestIdSchema.optional(),
    full: z.unknown().optional().describe("true returns the full record; default answers omit large bodies and name the detail read."),
    project: z.string().optional().describe("Project key, display name or repository folder, case-insensitive. Omission uses the designated seat or workspace project; unrestricted readers retain all projects."),
    status: z.unknown().optional().describe("One status or an array: inbox, assigned, blocked, done. Unknown values are ignored."),
    statuses: z.unknown().optional().describe("Alias for a status set; takes precedence over status."),
    openOnly: z.unknown().optional().describe("true excludes done tasks."),
    compact: z.unknown().optional().describe("Compact by default. false restores the previous projection with truncated details; full:true includes all details."),
    placement: z.unknown().optional().describe("pinned or unplaced; unknown values are ignored."),
    priority: z.unknown().optional().describe("One priority or an array: high, normal, low. Unknown values are ignored. Compact rows carry priority only when it is not normal."),
    limit: boundedNumericInput("list_tasks", "limit"),
    cursor: z.unknown().optional().describe("Pass nextCursor unchanged with the same filters and a fresh clientRequestId. Invalid cursors restart with cursorReset:true."),
    ids: z.unknown().optional().describe("Only these durable ids (array or comma-separated string). Unknown ids match no records."),
    query: z.string().optional().describe("Case-insensitive text query, or whole PR reference (2800, #2800, PR 2800, pull request 2800). PR references match stored links and linked pipelines on tasks. A designated seat reads only its own project; omission uses its designation."),
    updatedSince: z.unknown().optional().describe("Inclusive ISO timestamp. Invalid timestamps are ignored. Tasks use updatedAt; pipelines use createdAt."),
  }).passthrough(),
  get_task: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    compact: z.unknown().optional().describe("true returns a compact task row; the default remains the complete record."),
    taskId: entityIdSchema,
  }).passthrough(),
  deployment_status: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    kind: z.literal("host-retirement").optional().describe("Read the latest bounded host retirement observations for your project; omit for deployment status."),
    callerLaunchId: z.string().min(1).max(256).optional().describe("Optional for host-retirement: resolved server-side from your session. An explicit launchId from your task assignment must belong to you. A designated seat needs no spawn receipt."),
    project: z.string().min(1).max(256).optional().describe("Required for host-retirement; must match the authenticated caller's project."),
    cursor: z.string().min(1).max(512).optional().describe("Opaque page cursor: host-retirement returns cursor; deployment lists return nextCursor. Pass unchanged with the same query and a fresh clientRequestId; stop when hasMore is false."),
    deploymentId: z.string().min(1).optional(),
    operationId: z.string().min(1).optional(),
    limit: boundedNumericInput("deployment_status", "limit"),
    compact: z.boolean().optional()
      .describe("true: each deployment as {deploymentId, phase, sha, terminal, startedAt, finishedAt, error}."),
  }).passthrough(),
  resources: z.object({
    full: z.boolean().optional().describe("true includes every session row; default returns system/viewer and session memory totals with freshness."),
    compact: z.boolean().optional().describe("false restores the full session view."),
    clientRequestId: clientRequestIdSchema.optional(),
    fresh: z.boolean().optional(),
  }).passthrough(),
  conversation_migration: z.object({
    clientRequestId: clientRequestIdSchema,
    conversationId: z.string().min(1),
    action: z.enum(["reseat", "select-account", "retry", "rollback", "cancel", "withdraw", "keep-current"]).describe("select-account: explicit browser account choice, requires accountId; preserves the current model and effort and records an out-of-pool choice with caller attribution. reseat: on a structured conversation, records the chosen account as the conversation's intended account (reseat: intended); it moves there when it is next engaged. keep-current: messages held by a failed account switch go out on the account the conversation runs on. cancel: a claimed switch still waiting for its turn, by expectedRevision; the migration is rolled back and the reconfigure that owned it never applies, and the same cancel again answers cancel: replayed. withdraw: a queued switch the queue has not claimed, by operationId; a claimed one is refused with code SWITCH_CLAIMED and expectedRevision, the revision to cancel it by once its migration exists (null before)."),
    accountId: z.string().trim().min(1).optional().describe("select-account only: exact account to select. Never substituted. reseat remains automatic and refuses account fields."),
    expectedRevision: z.number().int().min(0).optional().describe("The migration's revision: required by retry, rollback and cancel."),
    operationId: z.string().min(1).optional().describe("withdraw: the queued reconfigure operation."),
    transcriptPath: z.string().optional(),
  }).passthrough(),
  agent_fleet: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    project: z.string().min(1).max(200).optional(),
    detail: z.boolean().optional(),
    conversationId: z.string().optional(),
    pipelineId: z.string().optional(),
    engine: z.enum(["claude", "codex", "copilot"]).optional(),
    model: z.string().optional(),
    effort: z.string().optional(),
    account: z.string().optional(),
    state: z.enum(["running", "waiting", "stalled", "limitWait", "throttled", "permission"]).optional(),
    limit: boundedNumericInput("agent_fleet", "limit"),
    cursor: z.string().optional().describe("Follow nextCursor with the same filters; expires after five minutes."),
  }).passthrough(),
  agent_activity: z.object({
    includeHints: z.boolean().optional().describe("true includes the static readMore hint; full:true also includes it."),
    clientRequestId: clientRequestIdSchema,
    full: z.unknown().optional().describe("true returns the full record; default answers omit large bodies and name the detail read."),
    conversationId: z.string().optional(),
    transcriptPath: z.string().optional(),
    project: z.string().optional(),
    includeGone: z.unknown().optional().describe("true includes gone lifecycles and dead hosts even with liveOnly:true."),
    liveOnly: z.boolean().optional(),
    cursor: z.string().optional().describe("Opaque nextCursor for remaining rows of the same observed page; use the same filters and options."),
    stallAfterMs: boundedNumericInput("agent_activity", "stallAfterMs")
      .describe("Silence under a live host that counts as a stall. A dead host over an open turn is always stalled."),
    limit: boundedNumericInput("agent_activity", "limit"),
    compact: z.boolean().optional()
      .describe("Compact by default; false retains full evidence fields. Each conversation as {conversationId, title, turnState, lifecycle, silentForMs, stalledForMs, pipeline}, plus reason and permission when a tool permission request holds the turn."),
  }).passthrough(),
  lifecycle_events: z.object({
    clientRequestId: clientRequestIdSchema,
    mode: z.enum(["query", "digest"]).optional().describe('"query" reads the journal; "digest" polls the bounded relay.'),
    project: z.string().optional(),
    pipelineId: z.string().optional(),
    conversationId: z.string().optional(),
    stageId: z.string().optional(),
    type: z.string().optional(),
    afterSeq: boundedNumericInput("lifecycle_events", "afterSeq").describe("Exclusive journal cursor for mode=query. Values clamp at zero and invalid values default to zero."),
    limit: boundedNumericInput("lifecycle_events", "limit"),
    subscriberId: z.string().optional().describe("Durable digest cursor owner; required for mode=digest."),
    maxItems: boundedNumericInput("lifecycle_events", "maxItems"),
    acknowledge: z.boolean().optional().describe("false polls the digest without advancing the cursor."),
  }).passthrough(),
  request_attention: z.object({
    clientRequestId: clientRequestIdSchema,
    waitFor: z.enum(["arrived", "accepted"]).optional().describe("Accepted from older callers and changes nothing: the call always answers once the notice is recorded."),
    target: focusTargetSchema,
    reason: z.string().min(1).describe("One operator-safe sentence saying why it is worth looking at. Never the target's contents."),
    intent: z.enum(["show", "open"]).optional().describe("What the request asks for: show the target, or open its own surface. Default show."),
    zoom: z.enum(["inspect", "situate"]).optional(),
    contextLabel: z.string().optional().describe("Named in the spoken sentence but never navigated to."),
    project: z.string().optional().describe("Required only for a target the server cannot attribute on its own (a board draft)."),
  }).passthrough(),
  dismiss_attention: z.object({
    clientRequestId: clientRequestIdSchema,
    target: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("conversation"),
        conversationId: z.string().min(1).optional().describe('Durable "conversation_…" id. The form to prefer.'),
        reasonId: z.string().min(1).optional(),
        path: z.string().min(1).optional().describe("Transcript .jsonl path. Supply at least one of the two."),
      }).passthrough(),
      z.object({ kind: z.literal("pipeline"), pipelineId: z.string().min(1), laneMovedAt: z.number().nullable().optional() }).passthrough(),
      z.object({ kind: z.literal("task"), taskId: z.string().min(1).describe("Board task id: its assignments and the lanes filed under it.") }).passthrough(),
      z.object({ kind: z.literal("update"), decisionId: z.string().optional() }).passthrough(),
      z.object({ kind: z.literal("report"), seq: z.number().int().positive() }).passthrough(),
      z.object({ kind: z.literal("prototype"), taskId: z.string().min(1).nullable(), reviewId: z.string().min(1) }).passthrough(),
      z.object({
        kind: z.literal("unconfirmed-delivery"),
        conversationId: z.string().regex(/^conversation_.{1,200}$/),
        operationId: z.string().min(1).max(200).optional(),
      }).strict(),
    ]).optional().describe("What to clear; omit to read the project panel."),
    project: z.string().min(1).optional().describe("Read form; defaults to your seat or maintenance project."),
    kinds: z.array(z.enum(["decision", "question", "plan", "permission", "delivery", "launch", "memory", "ask", "lane-decision", "lane-review", "prototype", "update"])).optional(),
    full: z.boolean().optional(),
    cursor: z.string().optional(),
    reason: z.string().max(200).optional().describe("One line retained beside who cleared the row."),
    acknowledge: z.object({ evidence: z.string().trim().min(1).max(2000) }).strict().optional().describe("Record that a decided round's answer was carried out through another path, with evidence; settles delivery without resending."),
    undo: z.boolean().optional().describe("true brings back what an earlier dismissal cleared."),
    escalate: z.object({
      reviewId: z.string().min(1).max(200).optional().describe("The decision round publish_prototype_review answered; required unless undo."),
    }).optional().describe("Hand a wait routed to you to the operator through a decision form instead of clearing it."),
  }).passthrough(),
  bridge_report: z.object({
    clientRequestId: clientRequestIdSchema,
    key: z.string().min(1).describe("Stable identity of this report. The same key always yields one log entry, so a retry after a host death is a no-op."),
    class: z.enum(["status", "completed", "failed", "blocked", "review_verdict", "question"]),
    summary: z.string().optional().describe("One line: what is now true, or the ask on blocked and question. Display limit 120 UTF-16 code units; longer text is shortened for display and Telegram and retained in the complete voice copy within its 8192 UTF-8 byte bound. In the operator's interface language."),
    sections: z.object({
      prod: z.array(z.string()).optional().describe("What reached production."),
      merged: z.array(z.string()).optional().describe("Merged, goes out with the next deploy."),
      inProgress: z.array(z.string()).optional().describe("What is running, a failure being retried included."),
      queued: z.array(z.string()).optional().describe("What starts next."),
      decision: z.array(z.string()).optional().describe("What the operator has to answer or do. Supply at most 3 decisions, each at most 200 UTF-16 code units; additional decisions appear only as a count in display and Telegram and remain in the complete voice copy within the whole-report byte limit."),
    }).partial().optional().describe("Short items, each one or two plain sentences. Display limit 200 UTF-16 code units per item. Longer items are omitted whole from the stored display body and Telegram, retained only in the complete voice copy with a warning, within the whole-report 8192 UTF-8 byte bound."),
    covers: z.array(z.string().min(1)).optional().describe("Keys of further outcomes this report speaks for."),
    coversOwed: z.boolean().optional().describe("true settles every outcome the seat tick owed whose wake reached you before this report."),
    body: z.string().optional().describe("Older free-text form, filed as one in-progress item per line. Prefer summary and sections."),
    correlatesDirective: z.string().optional().describe("clientRequestId of the directive this answers."),
    outcome: z.enum(["incident", "publication", "autonomy"]).optional().describe("Orchestrator only: autonomy for an ended episode appears in Done, uses its autonomy:<startedAt> key and returns chatText to repeat exactly in the seat conversation; incident when the report tells of something that went wrong and was handled (a lane stuck and restarted, lanes paused by the credit guard, a step done by hand); publication when something was published outside Delegatus's own deploy (the landing site, a release tag). Incident and publication outcomes retain their existing acknowledgement flow; body and Telegram copy are unchanged."),
    answersDirective: z.boolean().optional().describe("With correlatesDirective: true when this report answers that request in full, false for progress, a partial answer or a question back."),
  }).passthrough(),
  bridge_directive: z.object({
    clientRequestId: clientRequestIdSchema,
    rootTurnId: z.string().regex(/^[A-Za-z0-9_.:-]+$/).describe("The realtime turn this instruction came from. The delivery id derives from it, so a retry must reuse the same value."),
    utterance: z.number().int().min(0).describe("Index of this instruction within that turn, from 0."),
    instruction: z.string().min(1).describe("What the user asked for, in plain words. No board state, no tool output."),
    project: z.string().optional().describe("Route to THIS project's designated orchestrator (validated seat). Absent: routes to the orchestrator of the calling voice session's own canonical project."),
    ref: z.number().int().positive().optional().describe("seq of the report this answers, when it answers one."),
  }).passthrough(),
  get_orchestrator: z.object({
    seatTextPath: z.string().optional().describe("For sandboxed recipients, the exact full text path in a handoff or Legatus message. Returns a page of text. Repeat with byteOffset set to nextByteOffset until null."),
    byteOffset: z.number().int().nonnegative().optional(),
    clientRequestId: clientRequestIdSchema.optional(),
    project: z.string().min(1).describe("Project key, display name or repository name whose designated orchestrator to report on. Case and surrounding whitespace are ignored; lookup never waits for a completed catalog scan."),
    full: z.boolean().optional().describe("Compact by default: the seat without its mandate and role table, and counts for intentHistory and lineage. true returns every record whole."),
    designation: z.string().trim().min(1).max(128).optional().describe("The request key a rotation handoff names. The answer adds designation.state: committed, pending with recheckAfterSeconds and giveUpAt, late, abandoned with its reason, or unknown while the seat record cannot be read."),
  }).passthrough(),
  create_orchestrator: z.object({
    clientRequestId: clientRequestIdSchema,
    serviceTier: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional().describe("Codex catalog tier id; default selects Standard."),
    fast: z.boolean().optional().describe("Codex speed: true means priority; must agree with serviceTier."),
    project: z.string().min(1).describe("Known project key, display name or repository name this orchestrator will own. Case and surrounding whitespace are ignored."),
    conversationId: z.string().regex(/^conversation_/).optional().describe("Existing registered conversation to adopt. Delegatus validates its project, cwd, transcript, lifecycle, and operator authority before seating it."),
    mandate: z.string().optional().describe("Edited mandate text; defaults to the approved versioned orchestrator prompt."),
    cwd: z.string().optional().describe("Working directory; defaults to Delegatus's own checkout."),
    engine: z.enum(["claude", "codex"]).optional(),
    model: z.string().optional(),
    effort: z.string().optional(),
    accountId: z.string().optional(),
  }).passthrough(),
  send_message_to_orchestrator: z.object({
    clientRequestId: clientRequestIdSchema,
    recoveryOnly: recoveryOnlySchema,
    project: z.string().min(1).optional().describe("Project key, display name or repository name. Required except on a verified owner relay using its configured project. A designated seat passes \"legatus\" to reach this machine's Legatus. Ambiguous or unknown projects are refused."),
    machine: z.string().min(1).optional().describe("Linked machine label, installation id or 8-hex prefix. Delivery ends at that machine's shared project seat. Omit machine for local delivery, including every message to Legatus."),
    urgent: z.boolean().optional().describe("Legatus only. Send directly to the seat at its next turn boundary. Omit to include it in the ordinary wake agenda."),
    text: z.string().min(1).describe("The message. The recipient is resolved server-side as described for this tool: a local send reaches the project's selected seat, and a machine send ends at the remote project seat without resuming or creating it."),
  }).passthrough(),
  ask_orchestrator_in_parallel: z.object({
    clientRequestId: clientRequestIdSchema,
    project: z.string().min(1).describe("Known project key, display name or repository name whose busy orchestrator seat takes the side ask in parallel. Case and surrounding whitespace are ignored."),
    text: z.string().min(1).describe("The side ask, exactly as the operator gave it."),
  }).passthrough(),
  rotate_orchestrator: z.object({
    clientRequestId: clientRequestIdSchema,
    serviceTier: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional().describe("Codex catalog tier id; default selects Standard."),
    fast: z.boolean().optional().describe("Codex speed: true means priority; must agree with serviceTier."),
    project: z.string().min(1).describe("Known project key, display name or repository name whose orchestrator seat rotates to a fresh successor. Case and surrounding whitespace are ignored."),
    mandate: z.string().optional().describe("Successor mandate. Omitted: render the current built-in default and stamp its current prompt version, including when the incumbent has bespoke rules. Bounded predecessor handoff history is retained. Explicit text overrides the core; custom rules carry no default-version stamp."),
    keepIncumbentMandate: z.boolean().optional().describe("Deprecated compatibility flag; accepted and ignored. Omitted mandate always selects the current built-in default. To retain custom rules, pass their text explicitly as mandate."),
    handoffNotes: z.string().optional().describe("The successor receives the notes inline up to 2000 UTF-16 units and the remaining launch budget. Longer notes arrive as a preview with a full text file path."),
    cwd: z.string().optional(),
    engine: z.enum(["claude", "codex"]).optional(),
    model: z.string().optional(),
    effort: z.string().optional().describe("Reasoning effort for the successor; round-trips into its spawn like create_orchestrator's."),
    accountId: z.string().optional(),
    closeStuckIntent: z.object({
      clientRequestId: z.string().min(1).describe("The pending intent's own clientRequestId, from get_orchestrator."),
      seatEpoch: z.number().int().describe("The pending intent's seatEpoch, from get_orchestrator."),
      reason: z.string().trim().min(1).max(400).describe("Why it is closed; recorded as the intent's terminal error."),
    }).strict().optional().describe("Instead of rotating: close the project's stuck pending seat intent, moving it to history as terminal_error with reason. Only the operator, Legatus or the project's own seat; refused while its launch is live."),
  }).passthrough(),
  claude_cloud_task: z.object({ action: z.enum(["read", "prepare"]), project: z.string().trim().min(1).max(256),
    accountId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/).optional(), clientRequestId: clientRequestIdSchema.optional() }).strict(),
  codex_cloud_environment: z.object({ action: z.enum(["read", "set"]), project: z.string().trim().min(1).max(256),
    accountId: z.string().regex(/^[A-Za-z0-9_~-]{1,200}$/).optional(), environmentId: z.string().max(200).nullable().optional(),
    expectedRevision: z.number().int().nonnegative().optional().describe("For set: the override revision (overrideRevision on a read row, 0 before any override exists), not the binding revision."), after: z.string().max(1024).optional(), limit: z.number().int().min(1).max(100).optional(),
    clientRequestId: clientRequestIdSchema.optional() }).strict(),
  account_project_binding: z.object({
    clientRequestId: clientRequestIdSchema,
    fallback: z.boolean().optional().describe("Use this binding only when primary allowed accounts have no capacity. Required for set-fallback; optional on add."),
    action: z.enum(["list", "add", "remove", "set-fallback"]).optional()
      .describe("list reads the record; add, remove and set-fallback change a binding and return its stored state."),
    engine: z.enum(["claude", "codex"]).optional()
      .describe("Engine the account belongs to. Required for mutations."),
    accountId: z.string().trim().min(1).optional()
      .describe("Account to allow on, or stop allowing on, the project. Required for mutations."),
    project: z.string().trim().min(1).optional()
      .describe("Project whose allowed set to read or change. Defaults to your own on a list; required for mutations."),
  }).passthrough(),
  seat_tick_settings: z.object({
    lessonStats: z.literal(true).optional().describe("Project seat only. Send on its own to count answered and missing lesson requests over recent settled tasks from this project. A miss does not prove a rule was ignored."),
    pipelineStageRuntime: z.enum(["local", "codex-cloud"]).nullable().optional().describe("Default runtime for new eligible Codex stages. Send null to read, local or codex-cloud to set, separately from tick changes. Only the operator or this project's designated seat may read or set it. Existing pipelines keep their runtime."),
    turbo: z.object({ enabled: z.boolean().optional(), hours: z.union([z.number(), z.literal("episode")]).nullable().optional(), credits: z.boolean().optional(), creditAccounts: z.array(z.string()).optional(), why: z.string().max(500).nullable().optional() }).optional()
      .describe("Turbo: this project's live Codex conversations run their account's fastest tier. Operator enables/extends (1, 2, 4 or 8 hours, null until off, or 'episode' for active full autonomy). Omit hours on enable to follow an active episode or use 2 hours standalone. The seat may only shorten, turn off or withdraw credits (credits:false), with why. credits:true (paid-credit approval) is operator-only, from the panel."),
    autonomy: z.object({ enabled: z.boolean().optional(), hours: z.number().nullable().optional(), why: z.string().max(500).nullable().optional(), proactive: z.object({ enabled: z.boolean() }).strict().optional() }).optional()
      .describe("Full autonomy: operator enables/extends, default 8 hours, null unlimited. The seat may only shorten or turn off, with why. Other agents are refused. Wakes must be on. proactive.enabled is an episode-local, operator-enabled permission, off for old/imported and new episodes; the seat may turn it off with why. This flag alone does not start discovery or tasks."),
    autonomyDecision: z.object({ startedAt: z.string(), id: z.string().min(1).max(2000), decision: z.string().min(1).max(2000), why: z.string().min(1).max(2000), undo: z.string().min(1).max(2000), taskId: z.string().optional(), review: z.object({ reviewId: z.string(), chosen: z.array(z.number()), comment: z.string(), skip: z.literal(true).optional(), reject: z.literal(true).optional(), answers: z.array(z.object({ questionId: z.string(), options: z.array(z.number()), other: z.boolean().optional(), customText: z.string().optional(), skipped: z.literal(true).optional() })).optional() }).optional() }).optional()
      .describe("The active project's seat records every autonomous decision with its reason and concrete undo path. startedAt binds the episode; id makes retries idempotent. review optionally settles an open form (taskId omitted for a seat form); native caller approvals remain operator-only. Read verbose:true for the full log."),
    release: z.object({ enabled: z.boolean().optional(), askBeforePublish: z.boolean().optional(), minChanges: z.union([z.number(), z.string()]).nullable().optional(), minGapHours: z.union([z.number(), z.string()]).nullable().optional(), why: z.string().nullable().optional(), requestNow: z.boolean().optional(), taskId: z.string().optional(), hold: z.string().nullable().optional() }).optional()
      .describe("Automatic releases: off until enabled, 30 visible changes, 12-hour gap, six-hour production soak and screenshots every time. why is required from agents. requestNow skips amount/gap but keeps every blocker; hold names an incident, null clears it. Only the project seat or operator may turn askBeforePublish off, quoting the operator request. Read release status here."),
    problemId: z.string().trim().min(1).max(128).optional().describe("Read the full local problem report named by a wake, including after delivery. Undo or replacement returns null for the old identity."),
    autoRotate: z.object({ enabled: z.boolean().optional(), thresholdPercent: z.union([z.number(), z.string(), z.null()]).optional(), maxAgeHours: z.union([z.number(), z.string(), z.null()]).optional(), why: z.string().nullable().optional() }).optional()
      .describe("Automatic seat rotation, off by default, always at an idle moment with a handoff. thresholdPercent is 50–90 (default 50; null restores it); once Claude has compacted a seat on its own, the seat rotates and the trigger moves under that compaction point, until a seat of the same model is measured past it without compacting. maxAgeHours rotates a seat conversation older than that, 0–168 (default 6; 0 off; null restores it). Every non-gateway change requires why, naming the request."),
    curation: z.object({ enabled: z.boolean().optional(), intervalHours: z.union([z.number(), z.string()]).nullable().optional() }).optional()
      .describe("Role memory curator: independent per-project timer, enabled by default, minimum gap 1–168 hours, default 6; null restores 6. Every trigger respects this gap. Needs no reason."),
    maintenance: z.object({ enabled: z.boolean().optional(), intervalHours: z.union([z.number(), z.string()]).nullable().optional(), window: z.object({ timeZone: z.string(), weekdays: z.array(z.number()), startHour: z.number(), endHour: z.number() }).nullable().optional() }).optional()
      .describe("Board maintenance (#2162): one built-in agent on the seat tick, on by default; enabled:false turns it off. Each run first closes stopped lanes whose work is on the base branch or that stood 14 days with nothing moving, keeping branches and worktrees, and hands the rest to the seat. intervalHours is the minimum gap (1–168, default 3; null restores 3). Needs no reason. Optional window: IANA timeZone, ISO weekdays 1–7, startHour inclusive and endHour exclusive (0–24, same day); null removes it. Missed windows skip and overdue intervals coalesce into one run."),
    clientRequestId: clientRequestIdSchema,
    full: z.unknown().optional().describe("true returns the full record; default answers omit large bodies and name the detail read."),
    project: z.string().trim().min(1).optional()
      .describe("Project whose tick to read or change. Defaults to your own; another project's is allowed and is recorded as such."),
    enabled: z.boolean().optional()
      .describe("false stops every wake for that project until it is turned back on. There is no expiry unless untilMinutes gives one."),
    wakeIntervalMinutes: z.number().positive().nullable().optional()
      .describe("Minutes between wakes for that project; null restores the default hour."),
    untilMinutes: z.number().positive().nullable().optional()
      .describe("Optional expiry, in minutes from now, after which the on/off and cadence setting lapses back to the default. It preserves instruction authorship and the monitor prompt. Omit for a setting that stands until it is changed."),
    reason: z.string().trim().min(1).nullable().optional()
      .describe("Instructions the agent receives in full on every wake: what to do next and when to stop. Also the board card’s cadence explanation, required off the default schedule. The designated current seat replaces its own, legacy author-unknown and this project’s earlier-seat lines; operator lines stay. Other callers replace only their own lines. null clears the same block. Read instructionLines with verbose:true for authors and write dates. Preserved on schedule reset and expiry; the combined text is limited to 500 UTF-16 code units without truncation; recommended target 375."),
    monitorPrompt: utf16Text(16000, 1).refine(value => !!value.trim(), "monitorPrompt must contain non-whitespace text or be null").nullable().optional()
      .describe("Hard maximum 16000 UTF-16 code units in both raw and trimmed/redacted text; recommended target 12000. Your own additional prompt for this project's monitor: what every later scheduler-fired wake should look at, appended to the reasons and items the tick derives. Send a new one to replace it, null to clear it. Redacted before it is stored; refused, not truncated, when over the limit. It never changes whether or when a wake is sent, and needs no reason."),
    replaceLine: z.object({
      prefix: z.string().min(1).optional().describe("Replace the one note line starting with this text (leading spaces ignored). More or fewer than one match is refused."),
      index: z.number().int().min(0).optional().describe("Or the zero-based line number; given with prefix, that line must start with it."),
      text: z.string().describe("The new line."),
    }).optional().describe("Replace one line of the stored note without resending the rest."),
    removeLine: z.object({
      prefix: z.string().min(1).optional().describe("Remove the one note line starting with this text (leading spaces ignored)."),
      index: z.number().int().min(0).optional().describe("Or the zero-based line number; given with prefix, that line must start with it."),
    }).optional().describe("Remove one line of the stored note."),
    appendLine: z.string().min(1).optional()
      .describe("Append one line to the stored note. Edits apply in the order replaceLine, removeLine, appendLine, under the monitorPrompt limit and redaction; not combined with monitorPrompt."),
    noteOrigin: z.enum(["operator", "decision", "conclusion"]).optional()
      .describe("What the note lines this call adds or changes rest on: an order of the operator, a decision, or your own conclusion (the default). Unchanged lines keep theirs."),
    noteSource: z.string().trim().min(1).max(200).optional()
      .describe("Required with noteOrigin operator or decision: the message, form id or link it comes from."),
    verbose: z.boolean().optional()
      .describe("true: return the stored note once, as monitorPrompt, with the full settings. Every answer carries monitorPromptLength."),
  }).passthrough(),
  role_presets: z.object({
    clientRequestId: clientRequestIdSchema,
    workerLimit: z.object({ value: z.number().int().min(1).max(64).nullable(), project: z.string().trim().min(1).optional(), reason: z.string().trim().min(1).max(300) }).optional(),
    overrides: z.record(z.string(), z.object({
      config: z.object({ agentMemoryMaxBytes: agentMemoryMaxSchema, engine: z.string(), model: z.string(), effort: z.string(), serviceTier: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional() }).nullable().optional()
        .describe("A full { engine, model, effort } sets the role's row; null resets it to the shipped default."),
      variants: z.record(z.string(), z.object({ agentMemoryMaxBytes: agentMemoryMaxSchema, engine: z.string(), model: z.string(), effort: z.string(), serviceTier: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).optional() }).nullable()).optional()
        .describe("Builder and reviewer only, keyed by variant (trivial, frontend, docs, apply-fixes, frontend-fixes, docs-fixes; reviewer: trivial). A full config sets the variant, null resets it."),
      promptScaffold: z.null().optional().describe("null restores the shipped prompt text. A scaffold cannot be set from here."),
    }).passthrough()).optional()
      .describe("The mapping change, keyed by role id. Omit to read the registry. Engine and model must be in the launch catalogue and the effort valid for them, or the whole write is refused."),
    project: z.string().trim().min(1).optional()
      .describe("With overrides: write this project's own rows, over the machine's. Without: read that project's effective roles. Name it as any project-scoped tool does."),
    until: z.string().trim().min(1).nullable().optional()
      .describe("ISO date and time the project rows set by this write end; the machine's rows hold again after it. Omit or null for no end. Only with overrides and project."),
    expectedRevision: z.string().trim().min(1).optional()
      .describe("The registry revision this change was made against; a stale one is refused with the current registry. Only with overrides."),
    confirmAntigravity: z.array(z.string().trim().min(1).max(64)).max(64).optional()
      .describe("Row keys (builder, builder:frontend) the operator explicitly confirmed moving onto Antigravity (Gemini). Send it only after the operator said yes to that move for those rows; without it a write that moves a row onto Antigravity is refused. Only with overrides."),
    detail: z.boolean().optional()
      .describe("true: a read also carries each role's shipped values, whether its prompt is overridden, and the launch choices. Ignored with overrides."),
  }).passthrough(),
  voice_tools: z.object({
    clientRequestId: clientRequestIdSchema,
    action: z.enum(["list", "status", "propose", "remove"]),
    name: z.string().optional().describe("remove only; removal requires the operator browser and is refused here."),
    proposal: voiceToolProposalSchema.optional(),
  }).strict(),
  grant_agent_browser_access: z.object({
    clientRequestId: clientRequestIdSchema,
    workspaceId: z.string().optional().describe("Optional assertion of the workspace holding your seat's project. Omit to resolve it server-side."),
  }).passthrough(),
  auto_updates: z.object({
    clientRequestId: clientRequestIdSchema,
    enabled: z.boolean().optional()
      .describe("true turns automatic updates on, false turns them off. Omit to read the state."),
  }).passthrough(),
  /* Any value reaches the handler: its answer names the wrong field, where the
     protocol's own refusal would print a schema trace. */
  show_visual: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    kind: z.unknown().meta({ type: "string", enum: [...VISUAL_KINDS] }),
    title: z.unknown().optional().meta({ type: "string" }),
    data: z.unknown().meta({ type: ["object", "string"] }),
  }).passthrough(),
  account_limits: z.object({
    clientRequestId: clientRequestIdSchema.optional(),
    engine: z.enum(["claude", "codex", "copilot", "antigravity"]).optional().describe("Only this engine's accounts."),
    accountId: z.string().trim().min(1).optional().describe("Only this account."),
  }).passthrough(),
  issue_report: z.object({
    clientRequestId: clientRequestIdSchema,
    action: z.enum(["hints", "preview", "show", "publish"]).describe("hints: retain privacy findings by digest. preview: store text and agent judgment. show: read a preview back. publish: file an approved preview."),
    title: z.string().optional().describe("preview only: the public issue title in English, one line."),
    body: z.string().optional().describe("preview only: the public issue body in English in the repository's issue style: symptom, observed evidence, impact, expected behaviour, suggested investigation."),
    privacyJudgment: z.object({
      disposition: z.enum(["clear", "operator-review"]).optional().describe("Select operator-review for any unresolved privacy concern. Delegation requires an explicit clear disposition."),
      assessment: z.string().trim().min(1).max(3000),
      removed: z.string().trim().min(1).max(3000),
      harmlessHints: z.string().trim().min(1).max(3000),
      uncertainties: z.string().trim().min(1).max(3000),
    }).optional().describe("preview: your own judgment after reading the whole text, what you removed, hints judged harmless and why, and uncertainties."),
    digest: z.string().regex(/^[0-9a-f]{7,64}$/i).optional().describe("show and publish: the digest a preview answered."),
  }).passthrough(),
  telegram_bot_chats: z.object({
    clientRequestId: clientRequestIdSchema,
    includeInactive: z.boolean().optional().describe("Also list chats the bot left or was removed from. Default false."),
  }).passthrough(),
  telegram_bot_send: z.object({
    clientRequestId: clientRequestIdSchema,
    chat: z.string().trim().min(1).describe("The chat's alias, id, @username or t.me chat/topic link."),
    text: z.string().min(1).describe("The message. Plain text up to 16384 characters (split into up to 4 messages); html up to 4096 characters after entity parsing."),
    format: z.enum(["plain", "html"]).optional().describe("plain (default) or html: Telegram's HTML subset."),
    replyToMessageId: z.number().int().positive().optional().describe("Reply to this message in the same chat. Sent anyway if it no longer exists."),
    topicId: z.number().int().positive().optional().describe("Forum topic (message_thread_id) to post into."),
    silent: z.boolean().optional().describe("Send without a notification sound."),
  }).passthrough(),
  telegram_bot_send_media: z.object({
    clientRequestId: clientRequestIdSchema,
    chat: z.string().trim().min(1).describe("The allowlisted chat's alias, id, @username or t.me chat/topic link."),
    images: z.array(z.object({
      path: z.string().min(1).describe("Absolute JPEG or PNG path on the Viewer host, under a document root (by default handoff/ in the Viewer host's home)."),
      caption: z.string().max(1024).describe("Caption for this image, up to 1024 characters."),
    })).min(1).max(10).describe("One image sends sendPhoto; 2–10 images send one album."),
    format: z.enum(["plain", "html"]).optional().describe("Caption format; plain by default."),
    replyToMessageId: z.number().int().positive().optional(),
    topicId: z.number().int().positive().optional(),
    silent: z.boolean().optional(),
  }).passthrough(),
  telegram_bot_send_document: z.object({
    clientRequestId: clientRequestIdSchema,
    chat: z.string().trim().min(1).describe("The allowlisted chat's alias, id, @username or t.me chat/topic link."),
    document: z.object({
      path: z.string().min(1).describe("Absolute path on the Viewer host, under a document root (by default handoff/ in the Viewer host's home)."),
      filename: z.string().min(1).max(255).optional().describe("The name the chat shows; defaults to the file's own name. Must keep an allowed extension."),
      caption: z.string().max(1024).optional().describe("Caption, up to 1024 characters."),
    }).describe("The file to post as a document or streaming MP4 video."),
    operatorOrder: z.object({
      quote: z.string().trim().min(1).max(2000).describe("The operator's order, quoted; never the secret itself."),
      via: z.enum(["operator", "owner_relay"]).optional().describe("How the order reached you; operator by default."),
    }).optional().describe("Only for a secret the operator ordered sent to their own private chat with the bot."),
    format: z.enum(["plain", "html"]).optional().describe("Caption format; plain by default."),
    replyToMessageId: z.number().int().positive().optional(),
    topicId: z.number().int().positive().optional().describe("Forum topic (message_thread_id) to post into."),
    silent: z.boolean().optional().describe("Send without a notification sound."),
  }).passthrough(),
  telegram_bot_reactions: z.object({
    clientRequestId: clientRequestIdSchema,
    chat: z.string().trim().min(1).describe("The allowlisted chat's alias or ID."),
  }).passthrough(),
  telegram_bot_set_reaction: z.object({
    clientRequestId: clientRequestIdSchema,
    chat: z.string().trim().min(1).describe("The allowlisted chat's alias or ID."),
    messageId: telegramReactionMessageIdSchema.describe("ID of the message within the specified chat."),
    reaction: telegramReactionSchema.describe("One reaction. Telegram bots can set standard or explicitly allowed custom emoji."),
  }).passthrough(),
  relay_answer: relayAnswerSchema,
  relay_service_tools: relayServiceToolsSchema,
  relay_clones: z.strictObject({
    action: z.enum(["list", "create", "status", "cancel", "avatar", "set_photo"]),
    relay: z.string().min(1).max(128).optional(),
    name: z.string().max(128).optional(),
    username: z.string().max(32).optional(),
    requestId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
    clone: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
    "prompt": z.string().optional(),
    jobId: z.string().regex(/^[a-f0-9]{32}$/).optional(),
    candidate: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
    file: z.string().min(1).max(4096).optional(),
    none: z.literal(true).optional(),
    wait: z.boolean().optional().describe("For status or an avatar job read, poll every three seconds for up to 25 seconds."),
    clientRequestId: clientRequestIdSchema.optional(),
  }),
  relay_trusted_requesters: z.strictObject({
    action: z.enum(["list", "start_enrolment", "confirm", "decline", "remove"]),
    relay: z.string().min(1).max(128), target: z.string().min(1).max(128),
    label: z.string().max(128).optional().describe("Required for start_enrolment."),
    entryId: z.string().max(128).optional().describe("Required for confirm, decline and remove. Use the id returned by list."),
    clientRequestId: clientRequestIdSchema.optional(),
  }),
  relay_owner_history: z.object({
    action: z.enum(["chats", "groups", "messages", "media", "owner_tools", "private_chats", "private_messages", "business_chats", "business_reply",
      "business_reply_status", "memory_list", "memory_save", "memory_delete"]),
    chat: z.string().optional(), from: z.string().optional(), to: z.string().optional(),
    query: z.string().trim().min(1).max(256).optional().describe("chats only: a title match."),
    kind: z.enum(["group", "business", "clone_private", "pinned", "searchable"]).optional()
      .describe("chats: group, business or clone_private. memory_save: pinned or searchable."),
    state: z.enum(["on", "off"]).optional().describe("owner_tools only: the switch value to propose."),
    messageId: z.number().int().min(1).max(2147483647).optional(), directory: z.string().max(4096).optional(),
    cursor: z.string().max(400).optional(), limit: boundedNumericInput("relay_owner_history", "limit"),
    ...ownerHistoryFiltersSchema.shape,
    q: z.string().min(1).max(200).optional().describe("Search text: name or username on private_chats and business_chats (128 at most), entries on memory_list."),
    content: z.string().max(4096).optional().describe("business_reply text, or the caption with a file (1024 at most); memory_save entry text."),
    file: z.string().max(4096).optional().describe("business_reply: absolute path of any file under the Viewer host's document roots, up to 50 MB."),
    filename: z.string().max(128).optional(), mimeType: z.string().max(129).optional(),
    sendAs: z.enum(["photo", "video", "voice", "audio", "animation", "document"]).optional(),
    replyId: z.string().max(36).optional().describe("business_reply_status: the replyId business_reply returned."),
    title: z.string().max(1024).optional(),
    page: z.number().int().min(1).max(1000).optional(), documentId: z.number().int().optional(),
    clientRequestId: clientRequestIdSchema.optional(),
  }),
  telegram_bot_messages: z.object({
    clientRequestId: clientRequestIdSchema,
    chat: z.string().trim().min(1).describe("The chat's alias or chat id, as telegram_bot_chats lists it."),
    limit: boundedNumericInput("telegram_bot_messages", "limit"),
    cursor: z.string().optional().describe("nextCursor from the previous page."),
    since: z.string().optional().describe("ISO time; only messages at or after it."),
    maxChars: boundedNumericInput("telegram_bot_messages", "maxChars"),
  }).passthrough(),
};

/**
 * The sentence the session instructions carry about the operator's interface
 * language (docs/design/orchestrator-reports.md §4.2), composed when the
 * session starts, so every spawned agent reads it before its first `refine`.
 * Empty while no client has reported a language.
 */
export function operatorLanguageInstruction(locale: "en" | "uk" | null = readOperatorLocale()): string {
  if (!locale) return "";
  const language = locale === "uk" ? "Ukrainian" : "English";
  return ` The operator's interface language is ${language}: write board task text (create_task and update_task text, refine) and bridge reports in ${language}. Chat replies follow the language the operator writes to you in; task details, prompts and GitHub stay as they are.`;
}

function readOperatorLocale(): "en" | "uk" | null {
  try {
    return operatorLocale();
  } catch {
    return null;
  }
}

/** `figures`: the session's answers are read in Delegatus, where a figure is
    drawn. An answer that leaves for Telegram, or an outside client's own
    window, has no drawing surface and is told nothing about one. */
export function viewerMcpInstructions(locale?: "en" | "uk" | null, figures = true): string {
  return `${VIEWER_MCP_BASE_INSTRUCTIONS}${figures ? ` ${FIGURE_INSTRUCTIONS}` : ""}${operatorLanguageInstruction(locale === undefined ? readOperatorLocale() : locale)}`;
}

const FIGURE_INSTRUCTIONS = "Figures: your chat answer can draw. Use one when it reads faster than words: numbers compared, a flow with branches, a schedule. One number, a short list or a yes stays in words. Write a fenced block, or call show_visual {kind, title, data} with the same data. ```chart {\"type\":\"bar|line|area\",\"unit\":\"$\",\"x\":[\"Mon\"],\"series\":[{\"name\":\"Runs\",\"data\":[4]}]}, or type scatter with xLabel, yLabel and [x,y] points. ```metrics {\"items\":[{\"label\",\"value\":3,\"unit\",\"delta\":-1,\"against\":\"last week\",\"better\":\"down\"}]}. ```timeline {\"events\":[{\"at\":\"14:05\",\"label\",\"note\",\"state\":\"done|running|failed|waiting\"}]}. ```compare {\"rows\":[\"Cost\"],\"options\":[{\"name\",\"values\":[\"low\"],\"recommended\":true}]}. ```mermaid flowchart, sequenceDiagram or stateDiagram-v2, up to 50 lines. A pipe table sorts by itself. Text bound for Telegram, files, commits or tasks gets words.";

/** The tools of a session whose answers are read where nothing is drawn. */
export const TEXT_ONLY_MCP_TOOL_NAMES: readonly McpToolName[] = MCP_TOOL_NAMES.filter(name => name !== SHOW_VISUAL);

const VIEWER_MCP_BASE_INSTRUCTIONS = "This server is Delegatus, registered under the MCP key `viewer`, so its tools are named mcp__viewer__*. List tasks newest-first with status sets, openOnly, ids or query and follow nextCursor. Lists are compact by default; full:true retrieves complete records; get_pipeline is compact by default. Use get_task for complete records. Writes acknowledge changedFields and revision. Use seat_tick_settings verbose:true to read the complete monitor note. Use clientRequestId on mutations; pure reads may omit it for a fresh observation. Static readMore hints require includeHints:true or full:true. Reuse it only when replaying the same logical operation. Launch admission names new tasks before the agent starts, using the supplied title and a concise launcher brief or a short title derived from the prompt. Refinement is optional: for a legacy placeholder, update_task with refine: { text } supplies a short human title (3–10 words) on the first line and at most two concise sentences. Read-only roles skip refinement. A refine that answers TASK_NOT_FOUND means your conversation holds no task; carry on. Keep an existing meaningful title; the reply says already-named when one exists. Reuse the same text on retry. A task's text is for the human who reviews the board, and refine writes only that; agent-facing context (the prompt, the working notes, the ids, the rules, the state) belongs in the separate details field of create_task and update_task, condensed, which the card shows behind one collapsed Details row. Use agent_fleet first for compact counts by engine, model, effort and account; request detail or filters only when needed. Read the board through these tools rather than curl: list_pipelines with state `open` and compact: true for the open lanes, get_pipeline with stageId for one stage's conclusion, deployment_status and agent_activity with compact: true, and account_limits for each account's usage windows.";

function shortenSchemaDescriptions<T extends z.ZodType>(schema: T): T {
  const def = (schema as unknown as { _zod?: { def?: { type?: string; element?: z.ZodType } } })._zod?.def;
  let output: z.ZodType = schema;
  if (schema instanceof z.ZodObject) {
    output = schema.safeExtend(Object.fromEntries(Object.entries(schema.shape).map(([key, child]) => [key, shortenSchemaDescriptions(child)])));
  } else if (def?.type === "array" && def.element) {
    output = z.array(shortenSchemaDescriptions(def.element));
  }
  const description = schema.description;
  if (description) output = output.meta({ ...output.meta(), description: shortenHashesInText(description) });
  return output as T;
}

// The hook supplies this transport proof automatically. It is never part of
// the logical arguments, their digest, downstream payload or durable answer.
for (const name of MCP_TOOL_NAMES) TOOL_INPUT_SCHEMAS[name] = TOOL_INPUT_SCHEMAS[name].safeExtend({ nativeCallerProof: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional().describe("Injected by the synchronous Delegatus Claude hook. Omit in ordinary arguments; never invent or copy a proof.") }).meta(TOOL_INPUT_SCHEMAS[name].meta() ?? {});

// Build fixed protocol schemas once beside the tool definitions.
// Invalid optional task fields still reach the strict
// task validation callback below before a receipt can be acquired.
export const TOOL_TRANSPORT_SCHEMAS = Object.fromEntries(MCP_TOOL_NAMES.map(toolName => {
  const schema = TOOL_INPUT_SCHEMAS[toolName];
  // Retain the advertised proposal shape while letting the strict callback below
  // return INVALID_PROPOSAL before a receipt or domain handler can run.
  if (toolName === "voice_tools") return [toolName, schema.extend({
    // Zod's catch input has already been parsed and can have unknown keys removed.
    // An invalid sentinel keeps a refused proposal invalid at the strict callback.
    proposal: schema.shape.proposal.catch(() => null),
  })];
  if (toolName !== "create_task" && toolName !== "update_task") return [toolName, schema];
  const transport = z.object(schema.shape).passthrough().meta(schema.meta() ?? {}).safeExtend(Object.fromEntries(
    Object.entries(schema.shape).filter(([field, fieldSchema]) => fieldSchema.isOptional() || toolName === "create_task" && field === "dueAt")
      .map(([field, fieldSchema]) => [field, (field === "dueAt" && toolName === "create_task" ? fieldSchema.optional() : fieldSchema)
        .catch((context: { input: unknown } | undefined) => context?.input)]),
  )).meta(schema.meta() ?? {});
  // Advertise the strict requirement while missing/invalid dates reach our
  // callback for TASK_DUE_REQUIRED, before any receipt is acquired.
  return [toolName, toolName === "create_task" ? transport.meta({
    required: Object.entries(schema.shape).filter(([, field]) => !field.isOptional()).map(([name]) => name),
  }) : transport];
})) as typeof TOOL_INPUT_SCHEMAS;

/** Presentation only: neither a client name nor a User-Agent
 * grants caller identity or authority. */
export function mcpTextResultClient(name: unknown): boolean {
  return name === "codex-mcp-client" || name === "claude-code";
}

export function mcpToolResponse(result: McpToolResult, textOnly: boolean) {
  const supplied = result.ok && result.toolName === "relay_service_tools" ? relayImages(result) : [];
  const actionSent = result.ok && result.actionSent === true;
  let images = supplied;
  let unavailable: string | undefined;
  try { if (images.length) relayImageGuard(result)?.(); }
  catch (error) {
    images = [];
    unavailable = error && typeof error === "object" && "code" in error && error.code === "lease_lost" ? "lease_lost" : "media_unavailable";
  }
  if (unavailable) return {
    content: [{ type: "text" as const, text: JSON.stringify({ ok: false, toolName: result.toolName, code: unavailable,
      clientRequestId: null, replayed: false, actionSent,
      error: `Images unavailable: ${unavailable}.${actionSent ? " Service actions may already have run; do not repeat them." : ""}`, retryable: false }) }], isError: true,
  };
  /* A figure's call answers its writer in one line: the figure stands, or the field that is wrong. */
  if (result.toolName === SHOW_VISUAL) return {
    content: [{ type: "text" as const, text: result.ok ? String(result.shown) : `Not shown. ${result.error}` }],
    ...(textOnly ? {} : { structuredContent: Object.fromEntries(Object.entries(result)) }),
    ...(result.ok ? {} : { isError: true }),
  };
  const content = [{ type: "text" as const, text: JSON.stringify(result) }, ...images];
  const note = relayImageNote(result);
  if (note) content.push({ type: "text", text: note });
  // Ten 1 MiB previews plus the bounded service text fit below 14 MiB.
  if (images.length && Buffer.byteLength(JSON.stringify({ content })) > MAX_RELAY_IMAGE_CONTENT_BYTES) {
    content.splice(1);
    content.push({ type: "text", text: RELAY_IMAGE_LIMIT_NOTE });
  }
  return {
    content,
    ...(textOnly || supplied.length || note ? {} : { structuredContent: Object.fromEntries(Object.entries(result)) }),
    ...(result.ok && !(result.toolName === "relay_service_tools" && result.status === "relay_tools_unavailable") ? {} : { isError: true }),
  };
}

/** `figures: false` serves a session with no drawing surface: neither the tool nor a word about it. */
export function createViewerMcpServer(service: McpToolService, tools: readonly McpToolName[] = MCP_TOOL_NAMES, textOnly = false, figures = true): McpServer {
  // The SDK uses JSON Schema validation for outgoing elicitation, while tool
  // inputs use Zod. Stateless tool calls need no AJV instance or meta-schemas.
  // Keep the SDK's validator and its lifetime local to this server when used.
  let elicitationValidator: AjvJsonSchemaValidator | undefined;
  const server = new McpServer({ name: MCP_SERVER_NAME, version: "1.0.0" }, {
    maxToolInputElements: MCP_MAX_TOOL_INPUT_ELEMENTS,
    instructions: viewerMcpInstructions(undefined, figures),
    jsonSchemaValidator: { getValidator(schema) {
      return (elicitationValidator ??= new AjvJsonSchemaValidator()).getValidator(schema);
    } },
    capabilities: { experimental: { [MCP_TOOL_CATALOG_CAPABILITY]: { version: 1, tools: [...(figures ? MCP_TOOL_NAMES : TEXT_ONLY_MCP_TOOL_NAMES)] } } },
  });
  server.registerResource("memory-profile-format", "delegatus://memory-profile/format", {
    mimeType: "application/json", description: "File layout and bounds for a private Delegatus memory profile.",
  }, uri => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(memoryProfileFormat) }] }));
  // Codex code mode can forward the whole envelope to its model. Claude
  // forwards content and retains structuredContent as metadata. Keep their
  // JSON text once; internal clients still consume the structured object.
  // No registered tool declares outputSchema, so text-only output is valid.
  registerViewerMcpTools(server, service, figures ? tools : tools.filter(name => name !== SHOW_VISUAL), textOnly);
  return server;
}

/**
 * Register the Viewer MCP tools on a server: the one registry every surface
 * serves, the agents' stdio and `/api/mcp` servers and the external OAuth
 * endpoint (`src/lib/mcp/observer/http.ts`), so a tool added here appears on
 * each of them. `show_visual` is the exception: only a session whose answers
 * are read in Delegatus has it.
 */
export function registerViewerMcpTools(server: McpServer, service: McpToolService, tools: readonly McpToolName[] = MCP_TOOL_NAMES, textOnly = false): void {
  const response = (result: McpToolResult) => mcpToolResponse(result,
    textOnly || mcpTextResultClient(server.server.getClientVersion()?.name));
  for (const toolName of tools) {
    const taskMutation = toolName === "create_task" || toolName === "update_task";
    const schema = TOOL_INPUT_SCHEMAS[toolName];
    server.registerTool(toolName, {
      description: TOOL_DESCRIPTIONS[toolName] + (MCP_PAGE_CURSOR_TOOLS.has(toolName) ? ` ${mcpPageCursorDescription(toolName)}` : ""),
      inputSchema: shortenSchemaDescriptions(TOOL_TRANSPORT_SCHEMAS[toolName]).meta(TOOL_TRANSPORT_SCHEMAS[toolName].meta() ?? {}),
    }, async (args, extra) => {
      // The stdio adapter can refuse before it forwards a call to the Viewer.
      // Screen the key before either transport can track or echo it.
      const fileRefusal = telegramFileRequestIdRefusal(toolName, args as McpToolArgs);
      if (fileRefusal) return response(fileRefusal);
      if (taskMutation || toolName === "voice_tools") {
        const parsed = schema.safeParse(args);
        if (!parsed.success) {
          const issues = parsed.error.issues.map(issue => ({ field: issue.path.join("."), message: issue.message }));
          const missingDue = toolName === "create_task" && ((args as McpToolArgs).dueAt === undefined || (args as McpToolArgs).dueAt === null || (args as McpToolArgs).dueAt === "");
          // Keep the due-reason refusal family before dispatch or receipt admission.
          // Whether the current task needs a slip reason is still checked by the domain.
          const longDueReason = toolName === "update_task" && issues[0]?.field === "dueReason"
            && typeof args.dueReason === "string" && args.dueReason.trim().length > 200;
          const result = failure(toolName, String((args as McpToolArgs).clientRequestId), missingDue ? "TASK_DUE_REQUIRED" : longDueReason ? "TASK_DUE_REASON_REQUIRED" : toolName === "voice_tools" ? "INVALID_PROPOSAL" : "TASK_INVALID_FIELD",
            toolName === "voice_tools" ? "Invalid voice tools proposal. Use a registry package name with an optional version or a pinned entryFile; launch variables and inline credentials are refused."
              : issues.map(issue => `${issue.field}: ${issue.message}`).join("; "), false, false,
            { field: missingDue ? "dueAt" : issues[0]?.field, issues });
          return response(result);
        }
      }
      /* A call over the shared HTTP endpoint names its caller by the
         capability the route authenticated; it runs as that caller so every
         resolver reads the request's identity rather than this process's. */
      const httpCaller = mcpHttpCallerFromAuthInfo((extra as { authInfo?: unknown }).authInfo);
      const forwardedDeadline = ((extra as { _meta?: Record<string, unknown> })._meta)?.["delegatus/deadlineAt"];
      const callBudgetMs = (toolName === "telegram_bot_send_document" || toolName === "telegram_bot_send_media")
        ? cloneFileCallBudgetMs() ?? 30_000 : 30_000;
      const timeoutMs = typeof forwardedDeadline === "number" && Number.isFinite(forwardedDeadline)
        ? Math.max(0, Math.min(callBudgetMs, forwardedDeadline - Date.now())) : callBudgetMs;
      const deadline = deadlineSignal(timeoutMs, {
        /* Over stdio a client's cancel reaches `extra.signal`. Over the
           stateless HTTP endpoint it arrives on a later POST, to another
           server, so the route hands over a signal of its own for this call:
           aborted by that cancel, or by the client walking away. */
        signal: (() => {
          const cancelled = httpCaller?.cancelSignal(extra.requestId) ?? null;
          return cancelled ? AbortSignal.any([extra.signal, cancelled]) : extra.signal;
        })(),
        reason: "MCP tool deadline exceeded",
      });
      const finishClaim = trackMcpClaim(`${toolName}:${clientRequestId(args as McpToolArgs) ?? "unkeyed"}`);
      try {
        const authority: McpResponseAuthority = { checks: [] };
        const curatorResponse: McpToolCallContext["curatorResponse"] = toolName === "curate_rules" ? {} : undefined;
        const call = () => service.callTool(toolName, args as McpToolArgs, {
          responseAuthority: authority,
          curatorResponse,
          signal: deadline.signal,
          deadlineAt: Date.now() + timeoutMs,
          /* #1629: the SDK hands the request's own `_meta` through on `extra`,
             which is the only place native work identity exists — the model
             never sees it and its arguments travel in a different namespace.
             Forwarded as context so a voice-selected card can be resolved for
             the turn that actually asked, rather than for whatever the
             conversation last pointed at. */
          nativeWork: nativeWorkFromRequestMeta((extra as { _meta?: unknown })._meta),
        });
        const result = await (httpCaller ? runAsMcpHttpCaller(httpCaller, call) : call());
        return response(responseAuthorityResult(toolName, args as McpToolArgs, authority,
          curatorDisclosureResult(toolName, args as McpToolArgs, curatorResponse, result)));
      } finally {
        finishClaim();
        deadline.release();
      }
    });
  }
}

/** The retired names exist only for a runtime-host-admitted update probe.
 * Ordinary stdio and HTTP servers never register them, so agents cannot
 * discover the compatibility surface in tools/list. */
export function createViewerMcpHealthProbeServer(service: McpToolService): McpServer {
  const server = createViewerMcpServer(service);
  // Older installed deployers compare the candidate against their full catalog.
  // Removal conditions: docs/verification/managed-mcp-catalog.md#bridge-removal.
  // This registration never enters bindings, policy, receipts or agent prompts.
  server.registerTool("suggest_replies", {
    description: "Deprecated update compatibility entry. Always refuses; use publish_prototype_review with a decision form.",
    inputSchema: z.looseObject({}),
    annotations: { readOnlyHint: true, destructiveHint: false },
  }, async () => {
    const result = {
      ok: false, code: "tool_retired", retryable: false,
      error: "Reply drafts are retired. Use publish_prototype_review with questions and no taskId to ask the operator in a decision form.",
    };
    return { isError: true, structuredContent: result, content: [{ type: "text", text: result.error }] };
  });
  for (const name of RETIRED_FLOW_TOOL_NAMES) {
    server.registerTool(name, {
      description: "Deprecated update compatibility entry. Always refuses; flows are retired, use the pipeline tools.",
      inputSchema: z.looseObject({}),
      annotations: { readOnlyHint: true, destructiveHint: false },
    }, async () => {
      const result = { ok: false, code: FLOW_RETIREMENT.code, retryable: false, error: RETIRED_FLOW_TOOL_ANSWER };
      return { isError: true, structuredContent: result, content: [{ type: "text", text: result.error }] };
    });
  }
  return server;
}

/** The `authInfo.clientId` the HTTP route stamps on an authenticated request. */
export const MCP_HTTP_CLIENT_ID = "llv-spawn-capability";

/** The authenticated HTTP caller the route attached to this request, or null
    for a request that did not come through it (every stdio call). */
function mcpHttpCallerFromAuthInfo(authInfo: unknown): (McpHttpCaller & { cancelSignal: (requestId: unknown) => AbortSignal | null }) | null {
  if (!authInfo || typeof authInfo !== "object") return null;
  const { clientId, token, extra } = authInfo as { clientId?: unknown; token?: unknown; extra?: { cancelSignal?: unknown; nativePeer?: McpHttpCaller["nativePeer"]; unidentified?: boolean; paginationIdentity?: unknown; oauthMember?: unknown } };
  if (clientId !== MCP_HTTP_CLIENT_ID || typeof token !== "string" || !token) return null;
  const lookup = typeof extra?.cancelSignal === "function" ? extra.cancelSignal as (requestId: unknown) => unknown : null;
  const member = extra?.oauthMember as { memberId?: unknown; grantId?: unknown } | undefined;
  return {
    ...(member && typeof member.memberId === "string" && member.memberId && typeof member.grantId === "string" && member.grantId
      ? { oauthMember: { memberId: member.memberId, grantId: member.grantId } }
      : extra?.nativePeer ? { nativePeer: extra.nativePeer } : extra?.unidentified ? {
      ...(typeof extra.paginationIdentity === "string" && extra.paginationIdentity ? { paginationIdentity: extra.paginationIdentity } : {}),
    } : { capability: token }),
    cancelSignal: (requestId) => {
      const signal = lookup?.(requestId);
      return signal instanceof AbortSignal ? signal : null;
    },
  };
}

/**
 * The Viewer owns production bindings, durable receipts, policy and recovery.
 * Forwarded stdio calls use that same service and original request key.
 */
export async function createProductionViewerMcpService(hostHealthProbe = false, stdio = false, taskExecutor = false): Promise<McpToolService> {
  // The admitted probe and its file scanner share the incumbent's registry
  // before promotion. Both must open it without running the new schema.
  if (stdio && hostHealthProbe) process.env[MCP_PROBE_READ_ONLY_ENV] = "1";
  /* Forward before importing policy, bindings or receipts. The Viewer owns
     one service and rechecks authority before disclosing a saved result.
     Linux native clients prove their process through a per-call Unix peer
     challenge. The admitted host probe keeps its local candidate service. */
  if (stdio && !hostHealthProbe) {
    const { callViewerMcp } = await import("./largeReads");
    let active = 0;
    return {
      async callTool(toolName, args, context = {}) {
        if (active >= 32) return failure(toolName, typeof args.clientRequestId === "string" ? args.clientRequestId : null,
          "tool_failed", "The MCP adapter has 32 calls in progress; retry with the original request key.", true);
        active++;
        try { return await callViewerMcp(toolName as McpToolName, args, context); }
        catch (error) {
          // Once fetch starts, a lost reply cannot establish whether a write
          // committed. Only the shared service may resolve the original key.
          const mutation = isMutatingMcpTool(toolName as McpToolName);
          return failure(toolName, typeof args.clientRequestId === "string" ? args.clientRequestId : null,
            mutation ? "outcome_unknown" : "tool_failed",
            error instanceof Error ? error.message : "Viewer MCP request failed", !mutation, false,
            mutation ? { outcome: "unknown", nextAction: "original-key-lookup" } : {});
        } finally { active--; }
      },
    };
  }
  // Initialize the Viewer's binding graph before the first tool dispatch.
  // Receipt construction remains lazy for the inline service; task calls keep
  // their complete service and protocol work in the owned executor.
  const {
    productionViewerControlDependencies,
    productionDomainDependencies,
    viewerMcpBindings,
    viewerMcpRecoverableTools,
    viewerMcpToolPolicy,
  } = await import("./bindings");
  if (!hostHealthProbe && !taskExecutor) {
    const { TASK_EXECUTOR_TOOLS, viewerTaskExecutor } = await import("./taskExecutor");
    const { currentMcpHttpCaller } = await import("./callerContext");
    let inline: Promise<McpToolService> | undefined;
    return { async callTool(name, args, context) {
      if (TASK_EXECUTOR_TOOLS.has(name) && currentMcpHttpCaller()) {
        try { return await viewerTaskExecutor().callTool(name, args, context); }
        catch (error) {
          /* The executor stopped before its reply, so a committed write had no
             answer. The receipt under the caller's own key holds that answer:
             ask once more through a fresh executor, which replays it or says
             what the receipt knows, and never runs a settled write again (#3757). */
          if (taskExecutorReplyLost(error) && isMutatingMcpTool(name as McpToolName) && typeof clientRequestId(args) === "string" && !context?.signal?.aborted) {
            try { return await viewerTaskExecutor().callTool(name, args, context); }
            catch (again) { return taskExecutorFailure(name, args, again); }
          }
          return taskExecutorFailure(name, args, error);
        }
      }
      if (!inline) {
        const created = createProductionViewerMcpService(hostHealthProbe, false, true);
        inline = created;
        created.catch(() => { if (inline === created) inline = undefined; });
      }
      let ready: McpToolService;
      try { ready = await inline; }
      catch (error) { return taskExecutorFailure(name, args, error); }
      return ready.callTool(name, args, context);
    } };
  }
  const controlDependencies = productionViewerControlDependencies(hostHealthProbe);
  const { withWorkspaceMcpFence } = await import("./workspaceFence");
  const { prepareAgentRegistry } = await import("@/lib/agent/registry");
  const service = createMcpToolService(
    viewerMcpBindings(undefined, controlDependencies),
    await openAsyncMcpReceiptStore(statePath("mcp-receipts.sqlite"), {
      legacyFilePath: statePath("mcp-receipts.json"),
    }),
    viewerMcpToolPolicy(undefined, hostHealthProbe),
    { timings: productionMcpToolTimings, recovery: viewerMcpRecoverableTools() },
  );
  return withMcpDispatchTurns(hostHealthProbe ? service : withWorkspaceMcpFence(
    service, productionDomainDependencies,
    async signal => (await prepareAgentRegistry(signal)).prepareNativeCallerArtifacts(signal),
  ));
}

/** The executor took the call and stopped before answering it. */
export function taskExecutorReplyLost(error: unknown): boolean {
  return error instanceof Error && /^task executor .* before its reply; look up the original request key$/.test(error.message);
}

export function taskExecutorFailure(name: string, args: McpToolArgs, error: unknown): McpToolResult {
  if (error instanceof McpReceiptsNotReadyError) {
    return failure(name, clientRequestId(args), "receipts_not_ready", error.message, true);
  }
  const mutation = isMutatingMcpTool(name as McpToolName);
  return failure(name, clientRequestId(args), mutation ? "outcome_unknown" : "tool_failed",
    error instanceof Error ? error.message : "task executor unavailable", !mutation, false,
    mutation ? { outcome: "unknown", nextAction: "original-key-lookup" } : {});
}

/** Start one request per timer turn so a burst of synchronous store reads
 * leaves the Viewer time to service sockets, cancellation and loop probes.
 * Awaited operations remain concurrent; no transaction or request key is
 * combined. Awaiting in the caller preserves its AsyncLocalStorage identity. */
export function withMcpDispatchTurns(service: McpToolService): McpToolService {
  const waiting: Array<() => void> = [];
  let scheduled = false;
  const next = () => {
    const resume = waiting.shift();
    if (!resume) { scheduled = false; return; }
    setTimeout(() => { resume(); next(); }, 0);
  };
  return { async callTool(name, args, context) {
    await new Promise<void>(resolve => {
      waiting.push(resolve);
      if (!scheduled) { scheduled = true; next(); }
    });
    if (context?.signal?.aborted || (context?.deadlineAt !== undefined && context.deadlineAt <= Date.now())) {
      // This queued invocation has entered no policy or receipt code. A prior
      // invocation under the same key may still have committed, so cancellation
      // cannot establish that the logical mutation was never executed.
      const mutation = isMutatingMcpTool(name as McpToolName);
      return failure(name, clientRequestId(args), mutation ? "outcome_unknown" : "tool_failed",
        "The MCP request ended while waiting for a dispatch turn.", !mutation, false,
        mutation ? { outcome: "unknown", nextAction: "original-key-lookup" } : {});
    }
    return service.callTool(name, args, context);
  } };
}

export async function startViewerMcpServer(): Promise<void> {
  installMcpLifecycle("mcp-stdio");
  const { admittedMcpHealthProbe, MCP_HEALTH_PROBE_CAPABILITY_ENV } = await import("./healthProbeAdmission");
  const healthProbeCapability = process.env[MCP_HEALTH_PROBE_CAPABILITY_ENV];
  delete process.env[MCP_HEALTH_PROBE_CAPABILITY_ENV];
  const hostHealthProbe = await admittedMcpHealthProbe(healthProbeCapability);
  const service = await createProductionViewerMcpService(hostHealthProbe, true);
  await serveViewerMcpStdio(service, hostHealthProbe);
}

/** Dedicated stdio entry lifetime, also used by process-level rehearsals. */
export async function serveViewerMcpStdio(service: McpToolService, healthProbe = false): Promise<void> {
  installMcpLifecycle("mcp-stdio");
  let shuttingDown = false;
  const admittedService: McpToolService = { callTool: (tool, args, context) => shuttingDown
    ? Promise.resolve(failure(tool, clientRequestId(args), "not_executed", "MCP is draining; retry the original clientRequestId", true, false,
      { outcome: "not-executed", nextAction: "retry-same-key" }))
    : service.callTool(tool, args, context) };
  const server = healthProbe
    ? createViewerMcpHealthProbeServer(admittedService)
    : createViewerMcpServer(admittedService);
  const transport = new StdioServerTransport();
  if (!healthProbe) {
    const { guardViewerMcpStartup } = await import("./startup");
    guardViewerMcpStartup(transport);
  }
  // The SDK does not close its transport on EOF. A dead client (including a
  // killed launcher) must not leave domain timers or in-flight reads resident.
  // This entry point owns a dedicated stdio process, never the Viewer server.
  const shutdown = async (reason: string, signal?: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logMcpLifecycle(reason, { signal });
    const timer = setTimeout(() => { logMcpLifecycle("drain-deadline"); process.exit(1); }, 35_000);
    // Closing the SDK first cancels requests that may still be committing.
    // Drain receipt writes before transport teardown and process exit.
    await drainMcpClaims();
    // Let the SDK enqueue the answer returned by the last completed handler,
    // then flush stdout before exit (including backpressured large receipts).
    await new Promise<void>(resolve => setImmediate(resolve));
    await server.close();
    await new Promise<void>(resolve => process.stdout.end(resolve));
    clearTimeout(timer);
    process.exit(0);
  };
  const end = (reason: string, signal?: string) => {
    void shutdown(reason, signal).catch(() => { logMcpLifecycle("shutdown-failed"); process.exit(1); });
  };
  process.stdin.once("end", () => end("stdio-eof"));
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => end("signal", signal));
  }
  await server.connect(transport);
}
