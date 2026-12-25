import { activeClaudeAccountId } from "@/lib/accounts/claude";
import { activeCodexAccountId, listCodexAccounts } from "@/lib/accounts/codex";
import { activeCopilotAccountId } from "@/lib/accounts/copilot";
import { inactiveAccountIds } from "@/lib/accounts/inactiveAccounts";
import { accountProjectBindings } from "@/lib/accounts/projectBindings";
import { loadSpawnNestingPolicy } from "@/lib/agent/nestingPolicy";
import { agentRegistry } from "@/lib/agent/registry";
import { readAttentionMarks } from "@/lib/attention/marks";
import { boardFor } from "@/lib/board/store";
import { statePath } from "@/lib/configDir";
import { sharedMemoryEnabled } from "@/lib/memory/settings";
import { readSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import { readOperatorSettings } from "@/lib/operator/settings";
import { projectWorkerLimit, readWorkerLimits } from "@/lib/operator/workerLimit";
import { loadPipelines } from "@/lib/pipelines/store";
import type { Pipeline } from "@/lib/pipelines/types";
import { canonicalProject } from "@/lib/projects/aliases";
import { cloudEnvironmentSelection } from "@/lib/projects/codexCloudEnvironments";
import { projectPresentation } from "@/lib/projects/presentation";
import { bridgeReportsSetting, githubCiDecidesSetting, mergeOnReviewSetting, pipelineStageRuntimeSetting, projectAgentMemoryMax } from "@/lib/projects/settings";
import { ROLE_DEFAULTS } from "@/lib/roles/defaults";
import { shippedVariantConfig } from "@/lib/roles/paramConfig";
import { projectRoleRows } from "@/lib/roles/projectRows";
import { loadRoleDefinitions, sameConfig } from "@/lib/roles/store";
import type { RoleConfig, RoleVariantId } from "@/lib/roles/types";
import { readAuto } from "@/lib/selfUpdate/auto";
import { taskLinkRow } from "@/lib/tasks/commands";
import { taskRevision } from "@/lib/tasks/revision";
import { taskSelectionSource } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import { transcribeBackendInfo } from "@/lib/transcribeBackend";
import { ttsBackendInfo } from "@/lib/ttsBackend";
import { CompanionStorage } from "@/lib/voiceCompanion/storage";

/*
 * What a Legatus change touches (docs/design/legatus/authority.md): how to read
 * the value the write replaces, in the shape its own writer accepts, and which
 * request puts it back. The undo is always the ordinary writer's request, so it
 * meets the same checks as a click on the same control.
 */

export const LEGATUS_SETTING_AREAS = {
  installation: { route: "/api/operator/settings", method: "PUT", keys: ["locale", "timeZone", "commitAttribution", "diskCleaner"] },
  project: { route: "/api/projects/settings", method: "PUT", project: true, keys: ["name", "archived", "agentMemoryMaxBytes", "mergeOnReview", "githubCiDecides", "bridgeReports", "pipelineStageRuntime"] },
  "shared-memory": { route: "/api/memory/settings", method: "PUT", project: true, keys: ["enabled"] },
  "agent-nesting": { route: "/api/spawn/policy", method: "PATCH", keys: ["maxAgentNestingDepth"] },
  dictation: { route: "/api/transcribe/backend", method: "POST", keys: ["backend"] },
  speech: { route: "/api/tts/backend", method: "POST", keys: ["backend", "voice"] },
  "voice-calls": { route: "/api/voice-companion/settings", method: "PUT", keys: ["enabled", "monthlyCapUsd", "backend", "callMemory", "timerTelegram"] },
} as const satisfies Record<string, { route: string; method: "PUT" | "PATCH" | "POST"; project?: true; keys: readonly string[] }>;
export type LegatusSettingArea = keyof typeof LEGATUS_SETTING_AREAS;
export const settingAreaIsProject = (area: LegatusSettingArea) => "project" in LEGATUS_SETTING_AREAS[area];

type Engine = "claude" | "codex";
export type LegatusSubject =
  | { kind: "call" }
  | { kind: "task"; id: string }
  | { kind: "pipeline"; id: string }
  /** An agent's conversation, by id; by its transcript when no record names it. */
  | { kind: "agent"; id: string }
  /** The marks one "needs you" dismissal writes (`@/lib/attention/marks`). */
  | { kind: "attention"; keys: string[] }
  /** The row that hands a card to a pipeline's agent. */
  | { kind: "task-link"; taskId: string; path: string | null; conversationId: string | null }
  /** Conversations on their projects' boards, by every path that shows them. */
  | { kind: "archive"; conversations: { project: string; conversationId: string | null; paths: string[] }[] }
  | { kind: "launch"; id: string }
  | { kind: "setting"; area: LegatusSettingArea; project?: string }
  | { kind: "seat-tick"; project: string }
  | { kind: "roles"; project?: string }
  | { kind: "worker-limit"; project?: string }
  | { kind: "updates" }
  | { kind: "cloud-environment"; project: string; accountId: string }
  | { kind: "account-binding"; engine: Engine; accountId: string; project: string }
  | { kind: "account-selection"; engine: Engine | "copilot" }
  | { kind: "account"; engine: Engine; accountId: string }
  | { kind: "account-policy" }
  | { kind: "reset-credit"; accountId: string };

export type LegatusState = Record<string, unknown>;
/** The step that puts an earlier record back; only a running undo reaches it (`src/app/api/legatus/changes/restore.ts`). */
export const LEGATUS_RESTORE = "legatus-change-record";
/** One request to a Delegatus writer, as its own control sends it. */
export interface LegatusStep { route: string; method: "PUT" | "PATCH" | "POST" | "DELETE"; params?: Record<string, string>; body?: Record<string, unknown> }

/** The task fields its writer can put back. Text and context are the card; notes, links and history stay as events. */
const TASK_FIELDS = ["text", "details", "status", "color", "icon", "priority", "dueAt", "dueTz", "board"] as const;
/** What an absent field is to the writer. */
const TASK_ABSENT: Partial<Record<typeof TASK_FIELDS[number], unknown>> = { details: null, color: "none", icon: null, priority: null, dueAt: null };

export function taskState(task: BoardTask): LegatusState {
  const row = task as unknown as LegatusState;
  return Object.fromEntries(Object.entries({ ...row, progress: task.progress ?? null }).filter(([key]) =>
    !["id", "revision", "updatedAt", "createdAt", "statusBy", "doneAdmissions", "prototypeReviews", "dueHistory", "assignments"].includes(key)));
}

/** A lane's own state, its text, its cards, its stage order, and each stage's edges and runtime under `stage:<id>`. */
function pipelineState(lane: Pipeline): LegatusState {
  return { state: lane.state, dismissed: !!lane.dismissedAt, task: lane.task, spec: lane.spec ?? null, repoDir: lane.repoDir,
    tasks: [...lane.taskIds ?? []].sort(), order: lane.stages.map(stage => stage.id),
    ...Object.fromEntries(lane.stages.map(stage => [`stage:${stage.id}`, {
      next: stage.next ?? null, onFail: stage.onFail ?? null, role: stage.role ?? null, account: stage.account ?? null, prompt: stage.prompt ?? null,
      access: stage.effectiveRole.access, engine: stage.effectiveRole.engine, model: stage.effectiveRole.model ?? null, effort: stage.effectiveRole.effort ?? null,
    }])) };
}

/** A lane edit undone by the lane's own actions, each only where it has an exact opposite. */
function pipelineUndo(change: LegatusUndoable, id: string): LegatusStep[] {
  const send = (body: Record<string, unknown>): LegatusStep => ({ route: "/api/pipelines/[id]", method: "PATCH", params: { id }, body });
  const fields = restorableFields(change);
  // The draft's text is one edit; an absent spec is an empty one to its writer.
  if (change.action === "update-draft") return [send({ action: "update-draft", ...Object.fromEntries(fields.map(key => [key, change.before![key] ?? ""])) })];
  return fields.flatMap(key => {
    const before = change.before![key], after = change.after?.[key];
    if (key === "order") return [send({ action: "reorder-stage", stageIds: before })];
    if (key === "state") return [send({ action: change.action === "pause" ? "resume" : "pause" })];
    if (key === "tasks") {
      const [was, is] = [before, after] as [string[], string[]];
      return [...is.filter(task => !was.includes(task)).map(taskId => send({ action: "unlink-task", taskId })),
        ...was.filter(task => !is.includes(task)).map(taskId => send({ action: "link-task", taskId }))];
    }
    const stageId = key.slice("stage:".length), was = before as LegatusState | null, is = after as LegatusState;
    if (was === null) return [send({ action: "remove-stage", stageId })];
    const moved = (field: string) => JSON.stringify(was[field] ?? null) !== JSON.stringify(is[field] ?? null);
    const fail = was.onFail as { to: string; maxRounds?: number; onExhausted?: string } | null;
    const runtime = ["role", "engine", "model", "effort", "access", "prompt", "account"].filter(field => moved(field) || moved("role") && ["engine", "model", "effort"].includes(field));
    return [
      ...(moved("next") ? [send({ action: "set-edge", stageId, edge: "pass", to: was.next })] : []),
      ...(moved("onFail") ? [send({ action: "set-edge", stageId, edge: "fail", to: fail?.to ?? null,
        ...(fail?.maxRounds !== undefined ? { maxRounds: fail.maxRounds } : {}), ...(fail?.onExhausted ? { onExhausted: fail.onExhausted } : {}) })] : []),
      ...(runtime.length ? [send({ action: "override-stage", stageId, ...Object.fromEntries(runtime.map(field => [field, was[field]])) })] : []),
    ];
  });
}

function seatTickState(project: string): LegatusState {
  const { enabled, wakeIntervalMinutes, reason, monitorPrompt, until, maintenance, curation, autoRotate, release, autonomy, turbo } = readSeatTickSettings(project);
  return { enabled, wakeIntervalMinutes, reason, monitorPrompt, until, maintenance: maintenance ?? null, curation: curation ?? null,
    autoRotate: autoRotate ?? null, release: release ?? null, autonomy: autonomy ?? null, turbo: turbo ?? null };
}

function settingState(area: LegatusSettingArea, project = ""): LegatusState {
  switch (area) {
    case "installation": {
      const settings = readOperatorSettings();
      return { locale: settings.locale?.value ?? null, localeSource: settings.locale?.source ?? null, timeZone: settings.timeZone?.value ?? null,
        commitAttribution: settings.commitAttribution?.value ?? true, diskCleaner: settings.diskCleaner?.value ?? true };
    }
    case "project": {
      const key = canonicalProject(project), shown = projectPresentation(key);
      return { name: shown.name?.value ?? null, archived: shown.archived?.value ?? false, agentMemoryMaxBytes: projectAgentMemoryMax(key) ?? null,
        mergeOnReview: mergeOnReviewSetting(key).enabled, githubCiDecides: githubCiDecidesSetting(key).enabled,
        bridgeReports: bridgeReportsSetting(key).enabled, pipelineStageRuntime: pipelineStageRuntimeSetting(key).runtime };
    }
    case "shared-memory": return { enabled: sharedMemoryEnabled(project) };
    case "agent-nesting": return { maxAgentNestingDepth: loadSpawnNestingPolicy().maxAgentNestingDepth };
    case "dictation": return { backend: transcribeBackendInfo().backend };
    case "speech": { const info = ttsBackendInfo(); return { backend: info.backend, voice: info.options.find(option => option.id === info.backend)?.voice ?? null }; }
    case "voice-calls": {
      const settings = new CompanionStorage().settings();
      return { enabled: settings.enabled, monthlyCapUsd: settings.monthlyCapUsd, backend: settings.requestedBackend, callMemory: settings.callMemory, timerTelegram: settings.timerTelegram };
    }
  }
}

/** The mapping rows somebody set, by row key; a row left at its default is absent. */
function roleState(project?: string): LegatusState {
  const kept = ({ engine, model, effort, serviceTier, agentMemoryMaxBytes }: RoleConfig) =>
    ({ engine, model, effort, ...(serviceTier ? { serviceTier } : {}), ...(agentMemoryMaxBytes != null ? { agentMemoryMaxBytes } : {}) });
  if (project) return Object.fromEntries(Object.entries(projectRoleRows(project)).map(([row, own]) => [row, { ...kept(own as RoleConfig), until: own.until }]));
  return Object.fromEntries(loadRoleDefinitions().flatMap(role => [
    { row: role.id as string, config: role.config, shipped: ROLE_DEFAULTS.find(shipped => shipped.id === role.id)?.config ?? null },
    ...Object.entries(role.variants ?? {}).map(([key, config]) => ({ row: `${role.id}:${key}`, config, shipped: shippedVariantConfig(role.id, key as RoleVariantId) })),
  ]).flatMap(({ row, config, shipped }) => config && !(shipped && sameConfig(config, shipped)) ? [[row, kept(config)]] : []));
}

/** The subject as it stands now, or null when there is none: a card before its creation, a lane that is gone. */
export function readLegatusSubject(subject: LegatusSubject): LegatusState | null {
  switch (subject.kind) {
    case "task": { const task = taskSelectionSource()?.read(subject.id); return task ? taskState(task) : null; }
    case "pipeline": {
      const lane = loadPipelines().find(row => row.id === subject.id);
      return lane ? pipelineState(lane) : null;
    }
    case "setting": return settingState(subject.area, subject.project);
    case "attention": return readAttentionMarks(subject.keys);
    case "task-link": {
      const task = taskSelectionSource()?.read(subject.taskId);
      return task ? { link: taskLinkRow(task, subject), status: task.status } : null;
    }
    case "archive": return { archived: subject.conversations.flatMap(({ project, paths }) => {
      const hidden = new Set(boardFor(project).prefs.hidden);
      return paths.filter(path => hidden.has(path));
    }).sort() };
    case "seat-tick": return seatTickState(subject.project);
    case "roles": return roleState(subject.project);
    case "updates": return { enabled: readAuto(statePath("self-update", "auto.json")).enabled };
    case "worker-limit": return { value: (subject.project ? projectWorkerLimit(subject.project) : readWorkerLimits().machine)?.value ?? null };
    case "cloud-environment": return { environmentId: cloudEnvironmentSelection(subject.project, subject.accountId).environmentId || null };
    case "account-binding": {
      const row = accountProjectBindings().find(binding => binding.engine === subject.engine && binding.accountId === subject.accountId
        && canonicalProject(binding.project) === canonicalProject(subject.project));
      return { bound: !!row, fallback: row?.fallback ?? false };
    }
    case "account-selection": {
      if (subject.engine === "copilot") return { active: activeCopilotAccountId() };
      return { active: agentRegistry().engineRouting(subject.engine).activeAccountId ?? (subject.engine === "claude" ? activeClaudeAccountId() : activeCodexAccountId()) };
    }
    case "account": return { inUse: !inactiveAccountIds(subject.engine).has(subject.accountId),
      ...(subject.engine === "codex" ? { spendCredits: listCodexAccounts().find(account => account.id === subject.accountId)?.spendCredits === true } : {}) };
    case "account-policy": return { automaticSwitching: agentRegistry().autoBalancePolicy("codex").enabled };
    case "reset-credit": return { availableResets: agentRegistry().readOnlySnapshot().quotaObservations.codex[subject.accountId]?.resetCredits?.availableCount ?? null };
    default: return null;
  }
}

/** The fields that differ, each with the value on either side. A subject that appeared or went is null on that side. */
export function changedState(before: LegatusState | null, after: LegatusState | null): { before: LegatusState | null; after: LegatusState | null } {
  const keys = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])]
    .filter(key => JSON.stringify(before?.[key] ?? null) !== JSON.stringify(after?.[key] ?? null));
  const pick = (state: LegatusState | null) => state && Object.fromEntries(keys.map(key => [key, state[key] ?? null]));
  return { before: pick(before), after: pick(after) };
}

export interface LegatusUndoable { id?: string; tool: string; action: string | null; subject: LegatusSubject; before: LegatusState | null; after: LegatusState | null; reason?: string }

/** Whether the change still stands, field by field, so an undo never overwrites a later choice. */
export function changeStillStands(change: LegatusUndoable, now = readLegatusSubject(change.subject)): boolean {
  // A created lane runs on; only one that already ended has nothing left to close.
  if (change.before === null && change.subject.kind === "pipeline") return now !== null && !["completed", "closed"].includes(String(now.state));
  if (change.before === null) return now !== null && Object.entries(change.after ?? {}).every(([key, value]) => JSON.stringify(now[key] ?? null) === JSON.stringify(value ?? null));
  const same = (value: unknown, key: string) => JSON.stringify(now?.[key] ?? null) === JSON.stringify(value ?? null);
  // The marks sit in several stores, so an undo that died between them left some already back.
  return restorableFields(change).every(key => same(change.after?.[key], key) || change.subject.kind === "attention" && same(change.before![key], key));
}

/** Whether the value from before the change is already back. */
export function changeReverted(change: LegatusUndoable, now = readLegatusSubject(change.subject)): boolean {
  if (change.before === null) return now === null || change.subject.kind === "pipeline" && now.state === "closed";
  return restorableFields(change).every(key => JSON.stringify(now?.[key] ?? null) === JSON.stringify(change.before![key] ?? null));
}

/** The fields of a change its undo puts back; the rest of the record stays a record. */
export function restorableFields(change: LegatusUndoable): string[] {
  const keys = Object.keys(change.before ?? {});
  switch (change.subject.kind) {
    case "task": return keys.filter(key => (TASK_FIELDS as readonly string[]).includes(key));
    case "seat-tick": return keys.filter(key => ["enabled", "wakeIntervalMinutes"].includes(key));
    case "pipeline": return keys.filter(key => key === "dismissed" ? false
      : key === "state" ? ["pause", "resume"].includes(change.action ?? "")
      : key === "tasks" ? ["link-task", "unlink-task"].includes(change.action ?? "")
      : key === "order" ? change.action === "reorder-stage"
      // Another repository also drops the pinned base, which no edit of the draft puts back.
      : key === "task" || key === "spec" ? change.action === "update-draft"
      : key === "repoDir" ? false
      // A stage taken out of the plan has no opposite action that keeps its place.
      : ["set-edge", "override-stage", "add-stage"].includes(change.action ?? "") && change.after?.[key] != null);
    case "setting": return keys.filter(key => change.before![key] !== null || ["name", "agentMemoryMaxBytes", "locale", "localeSource", "timeZone"].includes(key));
    case "attention": case "task-link": case "archive":
    case "roles": case "worker-limit": case "updates": case "cloud-environment": case "account-binding": case "account-selection": case "account": case "account-policy":
      return keys;
    default: return [];
  }
}

/** Whether an undo exists for this change at all; whether it still applies is read when it runs. */
export function legatusChangeUndoable(change: LegatusUndoable): boolean {
  if (change.before === null) return change.after !== null && (change.subject.kind === "task" || change.subject.kind === "pipeline");
  return restorableFields(change).length > 0;
}

/** The requests that put the recorded value back, or null when nothing can. */
export function legatusUndoSteps(change: LegatusUndoable, undoId: string): LegatusStep[] | null {
  const { subject, before } = change;
  if (before === null) {
    if (change.after === null) return null;
    if (subject.kind === "task") return [{ route: "/api/tasks/[id]", method: "DELETE", params: { id: subject.id } }];
    if (subject.kind === "pipeline") return [{ route: "/api/pipelines/[id]", method: "PATCH", params: { id: subject.id }, body: { action: "close" } }];
    return null;
  }
  const fields = restorableFields(change);
  if (!fields.length) return null;
  const values = Object.fromEntries(fields.map(key => [key, before[key] ?? null]));
  switch (subject.kind) {
    // The earlier record itself goes back; no request of a control can say when and by whom.
    case "attention": case "task-link": case "archive": return change.id ? [{ route: LEGATUS_RESTORE, method: "POST", params: { id: change.id } }] : null;
    case "task": {
      const task = taskSelectionSource()?.read(subject.id);
      if (!task) return null;
      return [{ route: "/api/tasks/[id]", method: "PATCH", params: { id: subject.id }, body: {
        expectedProject: task.project, expectedRevision: taskRevision(task),
        ...Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value ?? TASK_ABSENT[key as keyof typeof TASK_ABSENT] ?? null])),
      } }];
    }
    case "pipeline": return pipelineUndo(change, subject.id);
    case "setting": {
      const { route, method } = LEGATUS_SETTING_AREAS[subject.area];
      if (subject.area === "installation" && ("locale" in values || "localeSource" in values)) {
        const { localeSource: _source, ...rest } = values;
        // The language returns with how it was set: chosen, only detected, or not at all.
        const locale = "locale" in values ? values.locale : readOperatorSettings().locale?.value ?? null;
        const source = "localeSource" in values ? values.localeSource : readOperatorSettings().locale?.source;
        return [{ route, method, body: { ...rest, locale, ...(locale !== null && source ? { source } : {}), restore: true } }];
      }
      const body = { ...values, ...(subject.project ? { project: subject.project } : {}),
        // A voice belongs to its backend, and the writer takes the pair.
        ...(subject.area === "speech" ? { backend: values.backend ?? readLegatusSubject(subject)?.backend } : {}) };
      return [{ route, method, body }];
    }
    case "seat-tick": {
      const now = readSeatTickSettings(subject.project), next = { ...now, ...values };
      // A tick that is off or slowed must say why; the earlier note returns with it.
      const reason = !now.reason && (next.enabled === false || next.wakeIntervalMinutes != null)
        ? { reason: typeof change.reason === "string" ? change.reason : "The setting before a Legatus change was restored." } : {};
      return [{ route: "/api/monitor/seat-tick/settings", method: "PUT", body: { project: subject.project, ...values, ...reason } }];
    }
    // One request per row: a project's rows each keep their own end.
    case "roles": return Object.entries(values).map(([row, value]) => {
      const [role, variant] = row.split(":") as [string, string | undefined];
      const { until, ...config } = (value ?? {}) as LegatusState;
      const set = value === null ? null : config;
      return { route: "/api/roles", method: "PUT" as const, body: { overrides: { [role]: variant ? { variants: { [variant]: set } } : { config: set } },
        // Putting a row back where the operator had it needs no second confirmation.
        ...(config.engine === "antigravity" ? { confirmAntigravity: [row] } : {}),
        ...(subject.project ? { project: subject.project, ...(value === null ? {} : { until: until ?? null }) } : {}) } };
    });
    case "worker-limit": return [{ route: "/api/operator/worker-limit", method: "PUT", body: { value: values.value, ...(subject.project ? { project: subject.project } : {}) } }];
    case "updates": return [{ route: "/api/self-update/auto", method: "POST", body: { enabled: values.enabled } }];
    case "cloud-environment": return [{ route: "/api/projects/cloud-environments", method: "POST", body: { action: "set", project: subject.project, accountId: subject.accountId,
      environmentId: values.environmentId, expectedRevision: cloudEnvironmentSelection(subject.project, subject.accountId).revision, clientRequestId: undoId } }];
    case "account-binding": return [{ route: "/api/account-project-bindings", method: "POST", body: {
      engine: subject.engine, accountId: subject.accountId, project: subject.project,
      ...(before.bound === false ? { action: "remove" } : { action: "add", ...("fallback" in values ? { fallback: values.fallback } : {}) }) } }];
    case "account-selection": return typeof values.active === "string" ? [accountSelectionStep(subject.engine, values.active)] : null;
    case "account": return [
      ...("inUse" in values ? [accountUseStep(subject.engine, subject.accountId, values.inUse === true)] : []),
      ...("spendCredits" in values ? [{ route: "/api/accounts/codex/spend-credits", method: "PATCH" as const, body: { accountId: subject.accountId, spendCredits: values.spendCredits } }] : []),
    ];
    case "account-policy": return [{ route: "/api/accounts/codex/policy", method: "PATCH", body: { automaticSwitching: values.automaticSwitching } }];
    default: return null;
  }
}

export const accountSelectionStep = (engine: Engine | "copilot", id: string): LegatusStep => engine === "copilot"
  ? { route: "/api/accounts/copilot", method: "POST", body: { action: "select", id } }
  : { route: `/api/accounts/${engine}/active`, method: "POST", body: { id } };
export const accountUseStep = (engine: Engine, accountId: string, inUse: boolean): LegatusStep =>
  ({ route: "/api/accounts/inactive", method: "PATCH", body: { engine, accountId, inactive: !inUse } });
