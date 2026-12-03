import { workspaceRoute, requestWorkspaceScope } from "@/lib/team/workspaceRoute";
import { NextRequest, NextResponse } from "next/server";

import { requireOperatorAuthority } from "@/lib/agent/operatorAuthority";
import { publicationGateTools } from "@/lib/git/publicationCheckReceipt";
import { readCloudEnvironmentBindings, type CloudEnvironmentProjection } from "@/lib/projects/codexCloudEnvironments";
import { readClaudeCloudReadiness } from "@/lib/projects/claudeCloudTasks";
import { validAgentMemoryMax } from "@/lib/runtime/agentMemoryConfig";
import { projectAgentMemoryMax, setProjectAgentMemoryMax } from "@/lib/projects/settings";
import { githubRepositoryOfRemote } from "@/lib/forge/workLinks";
import { requestPipelineTick } from "@/lib/pipelines/controllerSignal";
import { canonicalProject, recordedProjectRemote } from "@/lib/projects/aliases";
import { viewerPostableReportChats, viewerReportChatTitle } from "@/lib/projects/reportDestination";
import {
  pipelineStageRuntimeSetting,
  setPipelineStageRuntime,
  validPipelineStageRuntime,
  codexCloudEnvironmentId,
  claudeCloudTasks,
  setClaudeCloudTasks,
  validClaudeCloudTasks,
  type ClaudeCloudTask,
  setCodexCloudEnvironmentId,
  validCodexCloudEnvironmentId,
  githubCiDecidesSetting, setGithubCiDecides,
  bridgeReportsSetting,
  mergeOnReviewSetting,
  effectiveReportTelegram,
  REPORT_NAME_MAX_CHARS,
  reportTelegramChoice,
  repositoryReportName,
  setBridgeReports,
  setMergeOnReview,
  setReportTelegram,
  type BridgeReportsSetting,
  type EffectiveReportTelegram,
  type MergeOnReviewSetting,
  type ReportTelegramChoice,
} from "@/lib/projects/settings";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { TelegramBotError, telegramBotService } from "@/lib/telegram/bot/service";
import { parseTelegramChatReference } from "@/lib/telegram/chatReference";
import { refuseAnonymous, recordTeamEvent, teamActor } from "@/lib/team";
import { assertProjectReportDestination } from "@/lib/team/workspaceDefaults";
import { TeamError } from "@/lib/team/members";
import { teamMode } from "@/lib/team/sessions";
import { scrubTelegramDiagnostic } from "@/lib/telegram/bot/diagnostics";
import fs from "node:fs";
import path from "node:path";
import { listFiles } from "@/lib/scanner";
import { lastScannedProjectCatalog } from "@/lib/scanner/scanCache";
import { projectCurationSnapshot } from "@/lib/projects/curation";
import { projectPresentation, setProjectPresentation, validProjectName } from "@/lib/projects/presentation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

function telegramVerificationFailure(error: unknown): NextResponse {
  if (error instanceof TelegramBotError) {
    const statuses: Record<string, number> = { bot_not_in_chat: 409, chat_unknown: 404, rate_limited: 429, network_failed: 503, timed_out: 503, telegram_failed: 503 };
    return NextResponse.json({ error: error.code, code: error.code, message: error.message }, { status: statuses[error.code] ?? 409, headers });
  }
  const reason = scrubTelegramDiagnostic(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  console.error("[project reports] Telegram chat verification failed", reason);
  return NextResponse.json({ error: "TELEGRAM_FAILED", message: `Telegram chat verification failed (${reason}); check the Telegram panel and server log, then retry` }, { status: 503, headers });
}

/** What the board's setting rows draw (#2187 §6, #2146): the settings, and
    whether the project has a GitHub repository to merge in at all. */
export interface ProjectSettingsResponse {
  /** Null uses the folder-derived name; an explicit name is display-only. */
  name: string | null;
  archived: boolean;
  agentMemoryMaxBytes?: number | null;
  ok: true;
  project: string;
  codexCloudEnvironmentId: string;
  claudeCloudTasks?: ClaudeCloudTask[];
  codexCloudEnvironments?: CloudEnvironmentProjection[];
  claudeCloudReadiness?: ReturnType<typeof readClaudeCloudReadiness>;
  pipelineStageRuntime?: "local" | "codex-cloud";
  pipelineStageRuntimeSetting?: ReturnType<typeof pipelineStageRuntimeSetting>;
  mergeOnReview: MergeOnReviewSetting;
  githubCiDecides: ReturnType<typeof githubCiDecidesSetting>;
  /** Whether the publisher can apply `githubCiDecides` to the project's
      checkout. Null while no checkout of the project is on record. */
  publicationHook: boolean | null;
  bridgeReports: BridgeReportsSetting;
  /** What the operator chose for reports besides the bridge log
      (docs/design/orchestrator-reports.md §5.6): a chat, "Log only"
      (`chat: null`), or null when they never chose. */
  reportTelegram: ReportTelegramChoice | null;
  /** Where reports actually go besides the log: the chat the operator chose.
      Null while they chose none or "Log only": nothing is posted to Telegram
      until a chat is chosen. */
  reportDestination: EffectiveReportTelegram | null;
  /** The chosen chat's title as Telegram names it, null with no chat chosen
      or none known; the seat's Reports chip shows it. */
  reportChatTitle: string | null;
  /** How many chats the bot may post in, so the step can offer a pick while
      nothing was chosen. */
  postableChats: number;
  /** The name the setup step prefills: the GitHub repository's, capitalised. */
  reportNameSuggestion: string | null;
  /** `<owner>/<repo>` of the project's recorded remote, null without one. */
  github: string | null;
}

function projectRootOf(key: string): string | undefined {
  return projectCurationSnapshot().manualProjects.find(row => canonicalProject(row.project) === key)?.root
    ?? lastScannedProjectCatalog()?.find(row => canonicalProject(row.project) === key)?.projectRoot;
}

/** The publisher's own capability rule, read from the project's checkout, which
    its lanes' worktrees come from: a few stats, no scan. */
function publicationHook(key: string): boolean | null {
  const root = projectRootOf(key);
  if (!root) return null;
  return fs.existsSync(path.join(root, ".git")) && publicationGateTools(root, path.resolve(process.cwd()), true).supportsCiPolicy;
}

/** The authority for `githubCiDecides`: the verified operator, and on a team
    install only the owner's own session. */
function installationOwner(request: NextRequest): boolean {
  return requireOperatorAuthority(request).ok && (teamMode() !== "team" || requestWorkspaceScope(request)?.owner === true);
}

function answer(project: string): ProjectSettingsResponse {
  const key = canonicalProject(project);
  const presentation = projectPresentation(key);
  const postable = viewerPostableReportChats();
  const choice = reportTelegramChoice(key);
  const stageRuntime = pipelineStageRuntimeSetting(key);
  return {
    ok: true,
    project: key,
    name: presentation.name?.value ?? null,
    archived: presentation.archived?.value ?? false,
    codexCloudEnvironmentId: codexCloudEnvironmentId(key),
    claudeCloudTasks: claudeCloudTasks(key),
    claudeCloudReadiness: readClaudeCloudReadiness(key),
    codexCloudEnvironments: readCloudEnvironmentBindings(key).bindings,
    pipelineStageRuntime: stageRuntime.runtime,
    pipelineStageRuntimeSetting: stageRuntime,
    agentMemoryMaxBytes: projectAgentMemoryMax(key),
    mergeOnReview: mergeOnReviewSetting(key),
    githubCiDecides: githubCiDecidesSetting(key),
    publicationHook: publicationHook(key),
    bridgeReports: bridgeReportsSetting(key),
    reportTelegram: choice,
    reportDestination: effectiveReportTelegram(key),
    reportChatTitle: viewerReportChatTitle(choice?.chat ?? null),
    postableChats: postable.length,
    reportNameSuggestion: repositoryReportName(key),
    github: githubRepositoryOfRemote(recordedProjectRemote(key)),
  };
}

function projectParam(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

type ReportChat = { chat?: string; chatId: string; alias: string | null; username?: string | null; isForum?: boolean | null; postAllowed: boolean };

function reportChoiceRefusal(actor: ReturnType<typeof teamActor>, project: string, chatId: string | null, chats: readonly ReportChat[]): NextResponse | null {
  const anonymous = refuseAnonymous(actor);
  if (anonymous) { anonymous.headers.set("Cache-Control", "no-store"); return anonymous; }
  try {
    assertProjectReportDestination(actor, project, chatId, reference => chats.find(chat => chat.chat === reference || chat.chatId === reference || chat.alias?.toLowerCase() === reference.toLowerCase()
      || (reference.startsWith("@") && chat.username?.toLowerCase() === reference.slice(1).toLowerCase()))?.chatId);
    return null;
  } catch (error) {
    if (error instanceof TeamError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status, headers });
    throw error;
  }
}

async function workspaceGET(request: NextRequest): Promise<NextResponse> {
  const project = projectParam(request.nextUrl.searchParams.get("project"));
  if (!project || project.length > 256) {
    return NextResponse.json({ error: "INVALID_REQUEST", message: "project is required" }, { status: 400, headers });
  }
  return NextResponse.json(answer(project), { headers });
}

/** The operator's switches, either or both in one write, and the Telegram
    report destination. Agents read the
    settings (get_orchestrator, list_pipelines) and have no write path (§9). */
async function workspacePUT(request: NextRequest): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(request);
  if (rejection) { rejection.headers.set("Cache-Control", "no-store"); return rejection; }
  const actor = teamActor(request);
  let payload: unknown = null;
  try {
    payload = await request.json();
  } catch {
    // fall through to the shape check
  }
  const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
  const project = projectParam(record?.project);
  const ci = record?.githubCiDecides;
  const merge = record?.mergeOnReview;
  const bridge = record?.bridgeReports;
  const cloud = record?.codexCloudEnvironmentId;
  const claudeTasks = record?.claudeCloudTasks;
  const stageRuntime = record?.pipelineStageRuntime;
  const memory = record?.agentMemoryMaxBytes;
  const name = record?.name;
  const archived = record?.archived;
  if (!validAgentMemoryMax(memory)) return NextResponse.json({ error: "INVALID_REQUEST", message: "agentMemoryMaxBytes must be null or integer bytes from 1 GiB through 1 TiB" }, { status: 400, headers });
  const telegram = record?.reportTelegram;
  let reportMessage: string | undefined;
  const telegramShape = telegram === undefined || telegram === null || (
    typeof telegram === "object" && !Array.isArray(telegram)
    && ((typeof (telegram as Record<string, unknown>).chat === "string" && !!((telegram as Record<string, unknown>).chat as string).trim())
      !== (typeof (telegram as Record<string, unknown>).link === "string" && !!((telegram as Record<string, unknown>).link as string).trim()))
    && typeof (telegram as Record<string, unknown>).name === "string" && !!((telegram as Record<string, unknown>).name as string).trim()
    && ((telegram as Record<string, unknown>).name as string).trim().length <= REPORT_NAME_MAX_CHARS
    && ((telegram as Record<string, unknown>).topicId === undefined || (Number.isSafeInteger((telegram as Record<string, unknown>).topicId) && ((telegram as Record<string, unknown>).topicId as number) > 0))
    && ((telegram as Record<string, unknown>).link === undefined || (telegram as Record<string, unknown>).topicId === undefined)
  );
  const shapeOk = (ci === undefined || typeof ci === "boolean")
    && (merge === undefined || typeof merge === "boolean")
    && (name === undefined || validProjectName(name))
    && (archived === undefined || typeof archived === "boolean")
    && (cloud === undefined || validCodexCloudEnvironmentId(cloud))
    && (claudeTasks === undefined || validClaudeCloudTasks(claudeTasks))
    && (stageRuntime === undefined || validPipelineStageRuntime(stageRuntime))
    && (bridge === undefined || typeof bridge === "boolean")
    && telegramShape
    && (ci !== undefined || name !== undefined || archived !== undefined || merge !== undefined || bridge !== undefined || telegram !== undefined || cloud !== undefined || claudeTasks !== undefined || stageRuntime !== undefined || memory !== undefined);
  if (!project || project.length > 256 || !shapeOk) {
    return NextResponse.json({ error: "INVALID_REQUEST", message: "project and a valid setting are required; name must be 1-80 characters or null, archived must be boolean" }, { status: 400, headers });
  }
  if (cloud !== undefined || claudeTasks !== undefined || stageRuntime !== undefined || ci !== undefined) {
    const authority = requireOperatorAuthority(request);
    if (!authority.ok) return NextResponse.json({ error: authority.error, code: "operator_only" }, { status: authority.status, headers });
  }
  /* Refused before any other field of the same write lands. */
  if (ci !== undefined && !installationOwner(request)) {
    return NextResponse.json({ error: "only the installation owner can change the publication checks", code: "operator_only" }, { status: 403, headers });
  }
  if (name !== undefined || archived !== undefined) {
    const authority = requireOperatorAuthority(request);
    if (!authority.ok) return NextResponse.json({ error: authority.error, code: "operator_only" }, { status: authority.status, headers });
    if (archived === true) {
      let files;
      try { files = await listFiles({ fresh: true }); }
      catch { return NextResponse.json({ error: "ACTIVITY_UNAVAILABLE", message: "could not verify project activity" }, { status: 503, headers }); }
      if (files.some(file => canonicalProject(file.project) === canonicalProject(project) && (file.proc === "running" || file.activity === "live"))) {
        return NextResponse.json({ error: "PROJECT_ACTIVE", message: "a running project cannot be archived" }, { status: 409, headers });
      }
    }
    const scope = requestWorkspaceScope(request);
    if (!requireOperatorAuthority(request).ok || (scope && (!scope.canAct(project) || !["owner", "manager"].includes(scope.access(project))))) {
      return NextResponse.json({ error: "project access changed", code: "workspace_denied" }, { status: 403, headers });
    }
  }
  /* The Telegram destination decides where a public post goes, so only the
     operator sets it, and only to a chat the bot may post in (§5.6). */
  if (memory !== undefined) {
    const authority = requireOperatorAuthority(request);
    if (!authority.ok) return NextResponse.json({ error: authority.error, code: "operator_only" }, { status: authority.status, headers });
  }
  if (telegram !== undefined) {
    const authority = requireOperatorAuthority(request);
    if (!authority.ok) return NextResponse.json({ error: authority.error, code: "operator_only" }, { status: authority.status, headers });
    if (telegram !== null) {
      const input = telegram as { chat?: string; link?: string; name: string; topicId?: number };
      const parsed = input.link ? parseTelegramChatReference(input.link) : null;
      if (input.link && !parsed) return NextResponse.json({ error: "INVALID_CHAT_REFERENCE", message: "enter a chat ID, @username or Telegram link" }, { status: 400, headers });
      const reference = parsed?.chat ?? input.chat!.trim();
      let match: ReportChat | undefined;
      let chats: readonly ReportChat[] = [];
      const service = telegramBotService();
      try {
        chats = service.listChats().chats;
        match = chats.find((entry) => (
          entry.chat === reference || entry.chatId === reference || entry.alias?.toLowerCase() === reference.toLowerCase()
          || (reference.startsWith("@") && entry.username?.toLowerCase() === reference.slice(1).toLowerCase())
        ));
        if (input.link || (!match && (/^-?\d+$/.test(reference) || reference.startsWith("@")))) {
          const added = await service.addChat(reference);
          chats = service.listChats().chats;
          match = chats.find((entry) => entry.chatId === added.chatId);
        }
      } catch (error) {
        return telegramVerificationFailure(error);
      }
      if (!match?.postAllowed) return NextResponse.json({ error: "CHAT_NOT_ALLOWED", message: "the bot is not in that chat or posting is not allowed" }, { status: 409, headers });
      const refusal = reportChoiceRefusal(actor, project, match.chatId, chats);
      if (refusal) return refusal;
      const requestedTopic = input.topicId ?? parsed?.topicId;
      const topicId = match.isForum !== false ? requestedTopic : undefined;
      if (requestedTopic && match.isForum === false) reportMessage = "This chat does not use topics; the report destination was saved for the whole chat without a topic.";
      const authority = requireOperatorAuthority(request);
      if (!authority.ok) return NextResponse.json({ error: authority.error, code: "operator_only" }, { status: authority.status, headers });
      const written = setReportTelegram(project, { chat: match.alias ?? match.chat ?? match.chatId, name: input.name.trim(), ...(topicId ? { topicId } : {}) }, "operator");
      if (written === false) return NextResponse.json({ error: "INTERNAL_ERROR", message: "could not persist the setting" }, { status: 500, headers });
    } else {
      const refusal = reportChoiceRefusal(actor, project, null, []);
      if (refusal) return refusal;
      if (setReportTelegram(project, null, "operator") === false) return NextResponse.json({ error: "INTERNAL_ERROR", message: "could not persist the setting" }, { status: 500, headers });
    }
  }
  if (typeof ci === "boolean") {
    if (!installationOwner(request)) {
      return NextResponse.json({ error: "project access changed", code: "workspace_denied" }, { status: 403, headers });
    }
    if (!setGithubCiDecides(project, ci, actor.kind === "member" ? actor.memberId : "operator")) {
      return NextResponse.json({ error: "INTERNAL_ERROR", message: "could not persist the setting" }, { status: 500, headers });
    }
  }
  if ((typeof merge === "boolean" && !setMergeOnReview(project, merge, "operator"))
    || (typeof cloud === "string" && !setCodexCloudEnvironmentId(project, cloud))
    || (claudeTasks !== undefined && !setClaudeCloudTasks(project, claudeTasks as ClaudeCloudTask[]))
    || (validPipelineStageRuntime(stageRuntime) && !setPipelineStageRuntime(project, stageRuntime, "operator"))
    || (typeof bridge === "boolean" && !setBridgeReports(project, bridge, "operator"))
    || (memory !== undefined && !setProjectAgentMemoryMax(project, memory))) {
    return NextResponse.json({ error: "INTERNAL_ERROR", message: "could not persist the setting" }, { status: 500, headers });
  }
  if (name !== undefined || archived !== undefined) {
    const actor = teamActor(request);
    const key = canonicalProject(project);
    const root = name === null ? projectRootOf(key) : undefined;
    try {
      await setProjectPresentation(key, { ...(name !== undefined ? { name: name as string | null } : {}),
        ...(typeof archived === "boolean" ? { archived } : {}), ...(root ? { folderName: path.basename(root) } : {}) },
      actor.kind === "member" ? actor.memberId : "operator", () => {
        const scope = requestWorkspaceScope(request);
        if (!requireOperatorAuthority(request).ok || (scope && (!scope.canAct(key) || !["owner", "manager"].includes(scope.access(key))))) throw new Error("PROJECT_ACCESS_CHANGED");
      });
    } catch (error) {
      if (error instanceof Error && error.message === "PROJECT_ACCESS_CHANGED") return NextResponse.json({ error: "project access changed", code: "workspace_denied" }, { status: 403, headers });
      return NextResponse.json({ error: "INTERNAL_ERROR", message: "could not persist the project presentation" }, { status: 500, headers });
    }
    if (name !== undefined) recordTeamEvent({ actor, action: "project.renamed", project: key });
    if (archived !== undefined) recordTeamEvent({ actor, action: archived ? "project.archived" : "project.unarchived", project: key });
  }
  /* The runner reads the merge setting on the controller's cycle, so a cycle
     now cancels at once any merge that only waits when the switch went off. */
  if (typeof merge === "boolean") requestPipelineTick();
  return NextResponse.json({ ...answer(project), ...(reportMessage ? { message: reportMessage, notice: "topic_removed" } : {}) }, { headers });
}

export const GET = workspaceRoute("/api/projects/settings", workspaceGET);

export const PUT = workspaceRoute("/api/projects/settings", workspacePUT);

/** Activity restores a shelved project for every member who can act in it.
 * The browser supplies only identity; the scanner supplies the activity proof.
 * Manual settings remain owner/manager writes through PUT. */
async function workspacePOST(request: NextRequest): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(request);
  if (rejection) return rejection;
  const authority = requireOperatorAuthority(request);
  if (!authority.ok) return NextResponse.json({ error: authority.error, code: "operator_only" }, { status: authority.status, headers });
  let body: unknown;
  try { body = await request.json(); } catch { /* invalid below */ }
  const record = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  const project = canonicalProject(projectParam(record?.project));
  if (!project || project.length > 256 || Object.keys(record ?? {}).some(key => key !== "project")) {
    return NextResponse.json({ error: "INVALID_REQUEST" }, { status: 400, headers });
  }
  const allowed = () => {
    const scope = requestWorkspaceScope(request);
    if (!requireOperatorAuthority(request).ok || (scope && !scope.canAct(project))) throw new Error("PROJECT_ACCESS_CHANGED");
  };
  try {
    allowed();
    const before = projectPresentation(project).archived;
    if (!before?.value) return NextResponse.json({ ok: true }, { headers });
    const files = await listFiles({ fresh: true });
    if (!files.some(file => canonicalProject(file.project) === project && (file.proc === "running" || file.activity === "live"))) {
      return NextResponse.json({ error: "PROJECT_INACTIVE" }, { status: 409, headers });
    }
    await setProjectPresentation(project, { archived: false }, "activity", () => {
      allowed();
      if (JSON.stringify(projectPresentation(project).archived) !== JSON.stringify(before)) throw new Error("PROJECT_PRESENTATION_CHANGED");
    });
    return NextResponse.json({ ok: true }, { headers });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    if (reason === "PROJECT_ACCESS_CHANGED") return NextResponse.json({ code: "workspace_denied" }, { status: 403, headers });
    if (reason === "PROJECT_PRESENTATION_CHANGED") return NextResponse.json({ error: reason }, { status: 409, headers });
    return NextResponse.json({ error: "ACTIVITY_UNAVAILABLE" }, { status: 503, headers });
  }
}

export const POST = workspaceRoute("/api/projects/settings", workspacePOST);
