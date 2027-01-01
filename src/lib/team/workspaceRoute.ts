import type { Stats } from "node:fs";
import { NextRequest, NextResponse } from "next/server";

import { tokensMatch } from "@/lib/authToken";
import { agentCapabilityClaim, internalServiceClaim } from "@/lib/agent/callerClaims";
import { composerUploadOwner } from "@/lib/composerUploads";
import { MAX_ATTACHMENT_JSON_BYTES } from "@/lib/filePolicy";
import { readBoundedJson as readByteBoundedJson, ViewValidationError } from "@/lib/view/validation";
import { teamActor } from "./actor";
import { MEMBER_REQUIRED_CODE } from "./contract";
import { MEMBER_COOKIE, verifySessionValue } from "./sessions";
import { existingTeamStore, type TeamStore } from "./store";
import { ANY_MEMBER_WORKSPACE, memberTranscriptProject, workspaceProjectAccess, workspaceScope, type WorkspaceProjectAccess } from "./workspaceAccess";
import type { ImageReach } from "./workspaceExecution";
import { conversationWorkspacePrincipal, MEMBER_WORKSPACE_SET, workspacePrincipalAccess, type WorkspacePrincipal } from "./workspacePrincipal";
import { agentRegistry } from "@/lib/agent/registry";
import { callerConversationId } from "@/lib/agent/operatorAuthority";
import { currentLegatusSeat, localLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { agentSeatWriteRefusal } from "@/lib/orchestrator/seatAuthority";
import { seatMutationRefusal } from "@/lib/orchestrator/seatMutationGate";
import { canonicalProject } from "@/lib/projects/aliases";
import { openCodeSessionId } from "@/lib/scanner/opencodeNative";

type Scope = ReturnType<typeof workspaceScope>;
type Context = { params?: Promise<Record<string, string>> };

export function workspaceDenied(check = "route-target"): NextResponse<never> {
  return NextResponse.json({ error: `workspace access denied (${check})`, code: "workspace_forbidden", check }, { status: 403 }) as NextResponse<never>;
}

type Principal = { store: TeamStore; memberId: string; bound?: WorkspacePrincipal };

/** Who is asking, or null for the installation itself: its owner's scripts and
    services, an unbound agent, and every caller of an install without a team.
    Read the cookie directly: a member's bearer header never upgrades their role. */
function requestPrincipal(request: Request, keyed: boolean): Principal | null {
  const store = existingTeamStore();
  const registry = (id: string) => agentRegistry().conversation(id as `conversation_${string}`);
  const aliasesOf = keyed ? (id: string) => agentRegistry().conversationIdsOf(id) : undefined;
  if (!store?.hasActiveOwner()) {
    if (agentCapabilityClaim(request) === "valid" && conversationWorkspacePrincipal(registry, callerConversationId(request), store, aliasesOf))
      throw new WorkspaceRefusal("workspace authority is unavailable");
    return null;
  }
  if (agentCapabilityClaim(request) === "valid") {
    const bound = conversationWorkspacePrincipal(registry, callerConversationId(request), store, aliasesOf);
    return bound && { store, memberId: bound.memberId, bound };
  }
  if (internalServiceClaim(request, { readOnly: true }).claim === "valid") return null;
  const req = request instanceof NextRequest ? request : new NextRequest(request.url, { headers: request.headers });
  const live = verifySessionValue(store, req.cookies.get(MEMBER_COOKIE)?.value);
  if (live) return { store, memberId: live.member.id };
  // A verified operator bearer is the existing read-only automation entry.
  const token = process.env.LLV_TOKEN;
  if (token && ["GET", "HEAD"].includes(request.method)) {
    if (tokensMatch(request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "", token)) return null;
  }
  return { store, memberId: "" };
}

export function requestWorkspaceScope(request: Request): Scope | null {
  const caller = requestPrincipal(request, false);
  if (!caller) return null;
  const scope = workspaceScope(caller.store, caller.memberId);
  const principal = caller.bound;
  if (!principal) return scope;
  const allows = workspacePrincipalAccess(principal, caller.store);
  const allMemberProjects = principal.workspaceId === MEMBER_WORKSPACE_SET;
  const workspaces = allMemberProjects ? scope.workspaces : scope.workspaces.filter(workspace => workspace.id === principal.workspaceId);
  return { ...scope, owner: false, workspaces,
    projectFilter: { allowed: allMemberProjects ? scope.projectFilter.allowed : workspaces.flatMap(workspace => workspace.projects) },
    canAct: allows, canReadFile: allows, access: project => allows(project) ? scope.access(project) : "none" };
}

/** One request's authority over single projects. Each call of `decide` reads
    the live records of that project alone, so a caller asks again after its
    last read instead of holding an answer. */
export interface ProjectReader {
  memberId: string;
  owner: boolean;
  decide(project: string | null, owned?: boolean): WorkspaceProjectAccess;
}

/** The targeted counterpart of {@link requestWorkspaceScope}: null is no limit. */
export function requestProjectReader(request: Request): ProjectReader | null {
  const caller = requestPrincipal(request, true);
  if (!caller) return null;
  const within = caller.bound && (caller.bound.workspaceId === MEMBER_WORKSPACE_SET ? ANY_MEMBER_WORKSPACE : caller.bound.workspaceId);
  const member = caller.store.member(caller.memberId);
  return { memberId: caller.memberId, owner: !caller.bound && member?.status === "active" && member.role === "owner",
    decide: (project, owned = false) => workspaceProjectAccess(caller.store, caller.memberId, project, { owned, within }) };
}

/** Whether this request may read one conversation's project now. `owned` says
    the conversation's own registry record named the project. */
export function mayReadConversationProject(request: Request, project: string | null, owned: boolean): boolean {
  const reader = requestProjectReader(request);
  return !reader || reader.owner || memberTranscriptProject(project) && reader.decide(project, owned).access !== "none";
}

/** Where a conversation belongs. `owned` is set when its registry record said
    so, which also proves that the project exists. */
export interface ConversationPlacement {
  project: string | null;
  owned: boolean;
}

/** Resolve authority from persisted ownership before accepting a caller's hint. */
export async function workspaceConversationResolver(options?: { skipColdKeyInitialization?: boolean }): Promise<(identity: string) => string | null> {
  const place = await conversationPlacementResolver(options);
  return identity => place(identity).project;
}

async function conversationPlacementResolver(options?: { skipColdKeyInitialization?: boolean }): Promise<(identity: string) => ConversationPlacement> {
  const [{ agentRegistry }, { conversationProjectKey }, { conversationCatalogEntry }] = await Promise.all([
    import("@/lib/agent/registry"), import("@/lib/accounts/conversationProject"), import("@/lib/scanner/conversationCatalog"),
  ]);
  const stated = (project: string | null): ConversationPlacement => ({ project, owned: project !== null });
  return identity => {
    if (openCodeSessionId(identity)) {
      const entry = conversationCatalogEntry(identity);
      return { project: entry?.engine === "opencode" ? entry.project : null, owned: false };
    }
    const registry = agentRegistry();
    if (identity.startsWith("spawn:")) {
      const receipt = registry.spawnReceipt(identity.slice(6));
      const owner = receipt ? registry.conversation(receipt.conversationId, options) : null;
      return stated(receipt ? conversationProjectKey(owner?.projectOwnership, receipt.launchProfile) : null);
    }
    const conversation = identity.startsWith("conversation_")
      ? registry.conversation(identity as `conversation_${string}`, options)
      : registry.conversationForPath(identity, options);
    const profile = conversation?.generations.at(-1)?.launchProfile ?? registry.launchProfileForPath(identity, options);
    const recorded = conversationProjectKey(conversation?.projectOwnership, profile);
    if (recorded) return stated(recorded);
    const entry = conversationCatalogEntry(identity);
    return { project: entry ? conversationProjectKey(null, null, { project: entry.project }) : null, owned: false };
  };
}

/** A transcript without a recorded project can identify it through its
    own bound catalog row or header. Only that one file is read. */
async function describedTranscript(identity: string, signal: AbortSignal) {
  if (!identity.startsWith("/")) return null;
  const [{ agentRegistry }, { describeEntry }] = await Promise.all([import("@/lib/agent/registry"), import("@/lib/scanner/entry")]);
  try {
    const target = agentRegistry().conversationEntry({ path: identity });
    if (target.kind !== "legacy" && target.kind !== "ready") return null;
    if (target.path !== identity || (target.kind === "legacy" && !target.allowed)) return null;
    const entry = await describeEntry(target, signal);
    return entry && { project: entry.project, stat: entry.stat };
  } catch { return null; }
}

/** An in-memory catalog path alone cannot identify the bytes in an open
    file. For each legacy transcript use its bound catalog row or header,
    then match the descriptor even if the pathname has since been restored. */
export async function transcriptAuthority(request: Request, paths: readonly string[]) {
  const place = await conversationPlacementResolver({ skipColdKeyInitialization: true });
  const described = new Map<string, Awaited<ReturnType<typeof describedTranscript>>>();
  const limited = requestProjectReader(request)?.owner === false;
  if (limited) {
    for (const path of new Set(paths)) {
      if (!openCodeSessionId(path) && !place(path).owned) described.set(path, await describedTranscript(path, request.signal));
    }
  }
  const authorizeBatch = () => {
    const reader = requestProjectReader(request);
    return (path: string) => {
      if (!reader || reader.owner) return true;
      const { project, owned } = place(path);
      if (owned || openCodeSessionId(path)) return memberTranscriptProject(project) && reader.decide(project, owned).access !== "none";
      const named = described.get(path)?.project;
      return !!named && (!project || named === project) && memberTranscriptProject(named) && reader.decide(named).access !== "none";
    };
  };
  const verifyFile = limited ? async (path: string, stat: Stats, before: Stats) => {
    // The path used for admission and the descriptor supplying the bytes
    // must agree even for a registry-owned path. Appends remain readable.
    if (before.dev !== stat.dev || before.ino !== stat.ino || stat.size < before.size
      || (stat.size === before.size && stat.ctimeMs !== before.ctimeMs)) return false;
    if (!described.has(path)) return true;
    const matches = (file?: Stats) => file?.dev === stat.dev && file.ino === stat.ino
      && file.ctimeMs === stat.ctimeMs && file.size === stat.size;
    if (matches(described.get(path)?.stat)) return true;
    const current = await describedTranscript(path, request.signal);
    if (!current || !matches(current.stat) || !mayReadConversationProject(request, current.project, false)) return false;
    described.set(path, current);
    return true;
  } : undefined;
  return { authorizeBatch, verifyFile };
}

export async function workspaceConversationProject(identity: string): Promise<string | null> {
  return (await workspaceConversationResolver())(identity);
}

async function taskProject(id: string): Promise<string | null> {
  /* A keyed read: the gate asks for one task's project, not the collection. */
  const { loadTasksByIds } = await import("@/lib/tasks/store");
  return loadTasksByIds(new Set([id]), undefined, 1)[0]?.project ?? null;
}

async function pipelineProject(id: string): Promise<string | null> {
  const { loadPipelinesForList } = await import("@/lib/pipelines/store");
  return loadPipelinesForList().find(pipeline => pipeline.id === id)?.project ?? null;
}

async function pipelineReadProject(id: string): Promise<string | null> {
  const [{ findPipelineRecord }, { readPipelineCreationReceipt }] = await Promise.all([
    import("@/lib/pipelines/store"), import("@/lib/pipelines/creationQueue"),
  ]);
  const stored = findPipelineRecord(id);
  if (stored) return stored.project;
  const queued = await readPipelineCreationReceipt(id);
  const materialized = findPipelineRecord(id);
  if (materialized) return materialized.project;
  // A queue transition can expose both files to one read. The existing
  // unavailable response retains the caller's locator until a later read.
  if (queued.kind === "unavailable") throw new Error("pipeline creation ownership unavailable");
  return queued.kind === "found" ? queued.receipt.project : null;
}

/** Handlers expand `~`, resolve lexically and the filesystem follows links,
 * while the path recognizers read the raw segments: `<own>/worktrees/../../x`
 * names the own repository to them. Each form a handler can act on must
 * resolve to a permitted project. */
async function directoryProjects(value: string): Promise<(string | null)[]> {
  const [{ projectForCwd }, { realpath }, path, os] = await Promise.all([
    import("@/lib/scanner/describe"), import("node:fs/promises"), import("node:path"), import("node:os"),
  ]);
  const raw = value.trim();
  const lexical = path.resolve(raw === "~" || raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(1)) : raw);
  // A missing tail is created under its deepest existing ancestor, links included.
  let real: string | null = null;
  for (let base = lexical, tail = ""; !real; base = path.dirname(base)) {
    try { real = path.join(await realpath(base), tail); }
    catch {
      if (path.dirname(base) === base) break;
      tail = path.join(path.basename(base), tail);
    }
  }
  return [...new Set([lexical, real ?? lexical])].map(directory => projectForCwd(directory));
}

/** A client pid is a process identity like any other: it answers to the
 * project of the transcript the scanner attributes it to. A pid the scanner
 * attributes to nothing is refused, so a handler's fresher observation can
 * never turn it into a process the gate did not see. One index per request
 * serves a whole target batch. */
async function pidProjectIndex(): Promise<(value: string | number) => (string | null)[]> {
  const [{ completedFileScan }, resolve] = await Promise.all([import("@/lib/scanner/scanCache"), workspaceConversationResolver()]);
  const paths = new Map<number, string[]>();
  for (const entry of (await completedFileScan({ revalidate: false })).snapshot.files) {
    if (entry.pid !== null) paths.set(entry.pid, [...paths.get(entry.pid) ?? [], entry.path]);
  }
  return value => {
    const pid = Number(value);
    if (!Number.isInteger(pid) || pid <= 0) return [];
    return paths.get(pid)?.map(resolve) ?? [null];
  };
}

/* An upload's body is the file itself and names no resource. The gate leaves it
   unread, so the composer upload still streams to disk, and the query names the
   project the file is attached for. */
const UPLOAD_ROUTES = new Set(["/api/composer-upload", "/api/task-attachments"]);

/* These handlers accept inline attachment bytes. The workspace gate still
   resolves every target in their body before handing it to the route. */
const ATTACHMENT_JSON_ROUTES = new Set([
  "/api/conversation-host", "/api/tmux", "/api/runtime/send", "/api/runtime/steer",
  "/api/runtime/inject", "/api/runtime/queue", "/api/orchestrator/ghost", "/api/spawn",
]);

/** Every supplied resource is checked, including copied parents and nested targets. */
async function targetProjects(route: string, request: Request, ctx?: Context, conversationProject = workspaceConversationProject): Promise<(string | null)[]> {
  const url = new URL(request.url);
  if (route === "/api/files" && url.searchParams.get("view") === "storage-health") return [null];
  const projects: (string | null)[] = [];
  let input: Record<string, unknown> = {};
  let pidProjects: ReturnType<typeof pidProjectIndex> | null = null;
  const check = async (key: string, value: unknown): Promise<void> => {
    // Resource-panel panes belong to the owner's installation-wide snapshot.
    // A conversation supplied beside one does not grant access to that pane.
    if (["/api/conversation-host", "/api/tmux"].includes(route)
      && (key === "target" || (key === "action" && value === "kill-target"))) {
      projects.push(null);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) await check(key, item);
      return;
    }
    if (value && typeof value === "object") {
      const object = value as Record<string, unknown>;
      // Report acknowledgement addresses the installation's bridge queue.
      if (object.kind === "report") projects.push(null);
      for (const [nested, item] of Object.entries(value)) await check(nested, item);
      return;
    }
    // On every route, beside any other identity: handlers read it as a number or a string.
    if (key === "pid" && (typeof value === "number" || typeof value === "string")) {
      projects.push(...(await (pidProjects ??= pidProjectIndex()))(value));
      return;
    }
    if (typeof value !== "string" || !value) return;
    if (["project", "projectId"].includes(key)) projects.push(value);
    if (["cwd", "repoDir"].includes(key)) projects.push(...await directoryProjects(value));
    if (["taskId", "parentTaskId", "sourceTaskId"].includes(key)) projects.push(await taskProject(value));
    if (route === "/api/orchestrator/ghost" && ["askId", "retryAskId", "clientRequestId"].includes(key)) {
      const { readDeputies } = await import("@/lib/orchestrator/deputies");
      const row = readDeputies().find(row => key === "clientRequestId" ? row.clientRequestId === value.trim().slice(0, 128) : row.askId === value);
      if (row || key !== "clientRequestId") projects.push(row?.project ?? null);
    }
    if (["pipelineId", "sourcePipelineId"].includes(key)) projects.push(await pipelineProject(value));
    if (["launchId", "retryOfLaunchId", "sourceLaunchId"].includes(key)) {
      const { agentRegistry } = await import("@/lib/agent/registry");
      const { conversationProjectKey } = await import("@/lib/accounts/conversationProject");
      const registry = agentRegistry();
      const receipt = registry.spawnReceipt(value);
      const conversation = receipt ? registry.conversation(receipt.conversationId) : null;
      projects.push(receipt ? conversationProjectKey(conversation?.projectOwnership, receipt.launchProfile) : null);
    }
    if (key === "operationId" && route === "/api/runtime/delivery-progress") {
      const { readDeliveryProgress } = await import("@/lib/runtime/deliveryProgress");
      const record = readDeliveryProgress([value]).get(value);
      const { operationConversation } = await import("@/lib/runtime/operatorMessageDelivery");
      const owner = operationConversation(agentRegistry(), value);
      if (owner && record && owner !== record.conversationId) throw new WorkspaceRefusal("delivery owner mismatch");
      const recipient = owner ?? record?.conversationId;
      projects.push(recipient ? await conversationProject(recipient) : null);
    }
    if ((key === "keys" && route === "/api/attention/done") || (key === "done" && route === "/api/image")) {
      const { readDoneRows } = await import("@/lib/done/store");
      projects.push(readDoneRows().find(row => row.key === value)?.project ?? null);
    }
    if (key === "path" && ["/api/artifact", "/api/image"].includes(route)) {
      const { realpath } = await import("node:fs/promises");
      const { dirname } = await import("node:path");
      const { keptPictureProject, readablePlace, resolveLocal } = await import("@/lib/artifact/localFile");
      const { projectForCwd } = await import("@/lib/scanner/describe");
      try {
        /* A picture the report store kept answers for the project it lay in;
           any other path for the project of the directory it lies in. */
        const requested = resolveLocal(value);
        const place = readablePlace(requested);
        const kept = keptPictureProject(requested, place);
        const project = kept === undefined ? projectForCwd(dirname(await realpath(place))) : kept;
        const scope = requestWorkspaceScope(request);
        if (scope?.canReadFile(project)) projects.push(project);
        else {
          /* Files in stage scratch, the temp root or an evidence folder
             resolve to no workspace project; the task that shows one does. */
          const { taskFileProject } = await import("@/lib/taskAlbum/fileGrant");
          projects.push(scope ? await taskFileProject(scope, url.searchParams.get("taskId"), requested, undefined, url.searchParams.get("from")) : null);
        }
      } catch { projects.push(null); }
      return;
    }
    if (key === "name" && route === "/api/inbox") {
      /* A pasted picture is the operator's until a task shows it. */
      const scope = requestWorkspaceScope(request);
      const { taskInboxProject } = await import("@/lib/taskAlbum/fileGrant");
      projects.push(scope ? await taskInboxProject(scope, url.searchParams.get("taskId"), value) : null);
      return;
    }
    if (["conversationId", "sourceConversationId", "seatConversationId", "parentConversationId", "parent", "supersedes", "reviews", "launcherConversationId", "path", "paths", "src", "srcPath", "transcriptPath", "voiceFor"].includes(key)) projects.push(await conversationProject(value));
  };
  for (const [key, value] of url.searchParams) await check(key, value);
  if (!["GET", "HEAD"].includes(request.method) && !UPLOAD_ROUTES.has(route)) {
    // Clone keeps the exact body and headers for the production parser.
    if (!(request.headers.get("content-type") ?? "").includes("application/json")) return [null];
    let body: unknown;
    try {
      if (request.method === "POST" && ATTACHMENT_JSON_ROUTES.has(route)) {
        body = await readByteBoundedJson(request.clone(), MAX_ATTACHMENT_JSON_BYTES);
      } else {
        const { readBoundedJson } = await import("@/lib/attention/validation");
        body = await readBoundedJson(request.clone());
      }
    } catch (error) {
      if (error instanceof ViewValidationError && error.status === 413) throw error;
      return [null];
    }
    if (body && typeof body === "object" && !Array.isArray(body)) input = body as Record<string, unknown>;
    await check("body", body);
  }
  if (route === "/api/recorded-check") {
    if (input.action !== "read") return [null];
    const { recordedCheckInput } = await import("@/lib/recordedChecks/input");
    const { clientRequestId, ...envelope } = input;
    if (typeof clientRequestId !== "string" || !clientRequestId || clientRequestId.length > 256
      || !recordedCheckInput.strict().safeParse(envelope).success) return [null];
    const receiptId = input.receiptId;
    if (typeof receiptId !== "string" || !/^[a-f0-9]{64}$/.test(receiptId) || !callerConversationId(request)) return [null];
    const { readRecorded } = await import("@/lib/recordedChecks/store");
    projects.push(readRecorded(store => store.get(receiptId)?.binding.project ?? null, null));
  }
  if (route === "/api/logs/stream") {
    const { parseLogStreamSubs } = await import("@/lib/logTailStream");
    for (const sub of parseLogStreamSubs(url.searchParams.get("subs"))) projects.push(await conversationProject(sub.path));
  }
  if (["/api/task-album", "/api/task-spend", "/api/task-icons"].includes(route)) {
    for (const id of (url.searchParams.get("ids") ?? "").split(",").filter(Boolean)) projects.push(await taskProject(id));
  }
  const supplied = (key: string) => typeof input[key] === "string" && Boolean((input[key] as string).trim()) || Boolean(url.searchParams.get(key)?.trim());
  /* «Needs you» across projects (docs/design/legatus/build-plan.md, slice 4)
     names no project: its handler keeps only the rows of the projects the
     caller reaches, so it passes as the collection read its route declares. */
  const crossProjectDecisions = route === "/api/projects/decisions" && ["GET", "HEAD"].includes(request.method)
    && url.searchParams.get("scope") === "all";
  if ((route.startsWith("/api/projects/") || route.startsWith("/api/orchestrator/") || route === "/api/board" || route === "/api/timeline" || (route === "/api/tasks/curator" && request.method === "GET") || route === "/api/log/project-delete") && !supplied("project") && !crossProjectDecisions && !(route === "/api/orchestrator/ghost" && (supplied("askId") || supplied("retryAskId")))) return [null];
  if ((route === "/api/spawn" || route === "/api/spawn/validate") && request.method === "POST" && !supplied("cwd")) return [null];
  if (route === "/api/pipelines" && request.method === "POST" && (!supplied("project") || !supplied("repoDir"))) return [null];
  if (route === "/api/pipelines/preflight" && !supplied("repoDir")) return [null];
  if (UPLOAD_ROUTES.has(route) && !supplied("project")) return [null];
  if ((route.startsWith("/api/runtime/") && !["/api/runtime/snapshot", "/api/runtime/stream", "/api/runtime/delivery-progress"].includes(route)) && !supplied("conversationId")) return [null];
  if ((route === "/api/conversation-host" || route === "/api/tmux" || route.startsWith("/api/session")) && !supplied("path") && !supplied("conversationId")) return [null];
  const review = route === "/api/prototype-reviews/read" ? input.reviewId
    : route === "/api/image" ? url.searchParams.get("prototype") : null;
  if (typeof review === "string" && agentCapabilityClaim(request) === "valid"
    && (route === "/api/prototype-reviews/read" || !supplied("taskId"))) {
    const caller = callerConversationId(request);
    if (currentLegatusSeat(caller)) {
      const { legatusFormTarget } = await import("@/lib/prototypeReview/legatusRead");
      try { projects.push(legatusFormTarget(caller, review, route === "/api/image" ? null : undefined).project); }
      catch { projects.push(null); }
      return projects;
    }
  }
  // Taskless forms address the authenticated seat's project. The route has no
  // explicit task/project argument in this case; absence is not a global read.
  if (["/api/prototype-reviews", "/api/prototype-reviews/scope", "/api/prototype-reviews/read"].includes(route)
    && !supplied("taskId") && agentCapabilityClaim(request) === "valid") {
    const caller = callerConversationId(request);
    const [{ authorizedManagerSeats }, { productionManagerAuthoritySources }] = await Promise.all([
      import("@/lib/orchestrator/authority"), import("@/lib/orchestrator/managerAuthoritySources"),
    ]);
    const seat = authorizedManagerSeats(productionManagerAuthoritySources()).find(seat => seat.conversationId === caller);
    projects.push(seat?.project ?? null);
  }
  // An agent's secret request acts only in its own conversation's project.
  if (["/api/secret-requests", "/api/secret-requests/read"].includes(route) && agentCapabilityClaim(request) === "valid") {
    const caller = callerConversationId(request);
    projects.push(caller ? await conversationProject(caller) : null);
  }
  const params = await ctx?.params;
  if (params?.id && route.startsWith("/api/tasks/")) projects.push(await taskProject(params.id));
  if (params?.id && route.startsWith("/api/pipelines/")) projects.push(await (
    ["/api/pipelines/[id]", "/api/pipelines/[id]/transcript"].includes(route) && ["GET", "HEAD"].includes(request.method)
      ? pipelineReadProject(params.id) : pipelineProject(params.id)));
  if (params?.conversationId) projects.push(await conversationProject(params.conversationId));
  return projects;
}

/** Collections with a project field are filtered before encoding, never by client selection. */
export function filterWorkspaceRows<T extends { project?: string | null }>(scope: Scope | null, rows: readonly T[]): T[] {
  return scope && !scope.owner ? rows.filter(row => scope.access(row.project) !== "none") : [...rows];
}

/* The reads that open one conversation and stream it. Each is decided for the
   exact projects its request names, with nothing read about any other. */
const TRANSCRIPT_READS = new Set(["/api/conversations/entry", "/api/log", "/api/logs", "/api/logs/stream", "/api/session", "/api/pipelines/[id]/transcript"]);

function isTranscriptRead(route: string, request: Request): boolean {
  return TRANSCRIPT_READS.has(route) && (["GET", "HEAD"].includes(request.method) || route === "/api/logs");
}

/** Discovery names a project; the seat's own conversation proves it exists
    before any catalog was published. */
function isSeatRead(route: string, request: Request): boolean {
  return route === "/api/orchestrator/seat" && ["GET", "HEAD"].includes(request.method) && new URL(request.url).searchParams.get("scope") !== "all";
}

/** What the request names, as this caller stands to it now. Null: no limit. */
async function targetedDecision(route: string, request: Request, ctx?: Context): Promise<{ allowed: boolean; evidence: string } | null> {
  const caller = requestProjectReader(request);
  if (!caller || caller.owner) return null;
  const owned = new Set<string>();
  const place = await conversationPlacementResolver({ skipColdKeyInitialization: true });
  const projects = await targetProjects(route, request, ctx, async identity => {
    const placement = place(identity);
    if (placement.project && placement.owned) owned.add(placement.project);
    return placement.project ?? (TRANSCRIPT_READS.has(route) ? (await describedTranscript(identity, request.signal))?.project ?? null : null);
  });
  if (isSeatRead(route, request)) {
    const { discoverSeat } = await import("@/lib/orchestrator/seatDiscovery");
    for (const project of projects) {
      const seat = project ? discoverSeat(project).active?.conversationId : null;
      const placement = seat ? place(seat) : null;
      if (placement?.owned && placement.project === canonicalProject(project!)) owned.add(project!);
    }
  }
  // Authority is read after the last wait, so nothing above can outlive it.
  const reader = requestProjectReader(request);
  if (!reader || reader.owner) return null;
  const decisions = projects.map(project => ({ project, ...reader.decide(project, project !== null && owned.has(project)) }));
  const readable = decisions.map(decision => decision.access !== "none" && (!TRANSCRIPT_READS.has(route) || memberTranscriptProject(decision.project)));
  return {
    // A batch answers for each path on its own; one that is refused refuses itself.
    allowed: route === "/api/logs" ? readable.some(Boolean) : readable.length > 0 && readable.every(Boolean),
    evidence: JSON.stringify(decisions),
  };
}

/** The gate of one targeted read: decided before the handler and again after
    its last read, for an owner and a solo install too, because either can turn
    into a member while a file is being read. */
async function targetedRead(route: string, request: Request, ctx: Context | undefined, invoke: () => Response | Promise<Response>): Promise<Response> {
  const named = request.body ? request.clone() : request;
  let before: Awaited<ReturnType<typeof targetedDecision>>;
  try {
    if (requestProjectReader(request)?.memberId === "") return NextResponse.json({ error: "sign in required", code: MEMBER_REQUIRED_CODE }, { status: 401 });
    before = await targetedDecision(route, named.body ? named.clone() : named, ctx);
    if (before && !before.allowed) return workspaceDenied();
  } catch (error) { return error instanceof WorkspaceRefusal ? workspaceDenied() : unavailable(); }
  let response: Response;
  try { response = await invoke(); }
  catch (error) { if (error instanceof WorkspaceRefusal) return workspaceDenied(); throw error; }
  try {
    const after = await targetedDecision(route, named, ctx);
    if (!after || after.allowed && (!before || route === "/api/logs" || after.evidence === before.evidence)) return response;
    await response.body?.cancel();
    return after.allowed ? unavailable() : workspaceDenied("route-response-authority");
  } catch (error) {
    await response.body?.cancel();
    return error instanceof WorkspaceRefusal ? workspaceDenied("route-response-authority") : unavailable();
  }
}

/** Preserve the handler's signature and its existing test seams. The solo
 * fast path stays synchronous for synchronous handlers. */
export function workspaceRoute<F extends (...args: never[]) => unknown>(route: string, handler: F, collection = false): F {
  const invoke = handler as unknown as (...args: unknown[]) => Response | Promise<Response>;
  const wrapped = (request: Request, ...args: unknown[]): Response | Promise<Response> => {
    const replaced = seatMutationRefusal(request, route, agentSeatWriteRefusal);
    if (replaced) return replaced;
    if (isTranscriptRead(route, request) || isSeatRead(route, request)) {
      return targetedRead(route, request, args[0] as Context | undefined, () => invoke(request, ...args));
    }
    let scope: Scope | null;
    try { scope = requestWorkspaceScope(request); }
    catch { return unavailable(); }
    // Only this exact read includes the owner/solo fast paths in the fence.
    // Capture before params, module loading or queue IO can yield authority.
    if (route === "/api/pipelines/[id]" && ["GET", "HEAD"].includes(request.method)) {
      const before = scopeSignature(scope);
      return (async () => {
        try {
          if (scope && !scope.memberId) return NextResponse.json({ error: "sign in required", code: MEMBER_REQUIRED_CODE }, { status: 401 });
          const projects = await targetProjects(route, request, args[0] as Context | undefined);
          const current = requestWorkspaceScope(request);
          if (before !== scopeSignature(current) || (current && !current.owner
            && (!projects.length || projects.some(project => current.access(project) === "none")))) return workspaceDenied("route-authority");
          const response = await invoke(request, ...args);
          if (before !== scopeSignature(requestWorkspaceScope(request))) {
            await response.body?.cancel();
            return workspaceDenied("route-response-authority");
          }
          response.headers.set("Cache-Control", "private, no-store");
          return response;
        } catch (error) { return error instanceof WorkspaceRefusal ? workspaceDenied() : unavailable(); }
      })();
    }
    if (!scope || scope.owner) return invoke(request, ...args);
    // A request without a live session gets the team gate's sign-in refusal.
    if (!scope.memberId) return NextResponse.json({ error: "sign in required", code: MEMBER_REQUIRED_CODE }, { status: 401 });
    return (async () => {
      let projects: (string | null)[];
      const read = ["GET", "HEAD"].includes(request.method) || ["/api/attention/needs-you", "/api/prototype-reviews/read", "/api/secret-requests/read", "/api/spawn/validate", "/api/recorded-check"].includes(route);
      const managerWrite = route === "/api/projects/settings" && request.method === "PUT"
        || ["/api/projects/cloud-environments", "/api/projects/claude-cloud-tasks"].includes(route) && request.method === "POST";
      const legatusProject = route === "/api/orchestrator/seat" && request.method === "POST"
        ? localLegatusProject() : null;
      const permitted = (project: string | null) => read ? scope!.access(project) !== "none"
        : (scope!.canAct(project) || route === "/api/orchestrator/seat" && request.method === "POST"
          && !!legatusProject && project === legatusProject && scope!.workspaces.length > 0 && scope!.projectFilter.allowed.length > 0)
          && (!managerWrite || ["owner", "manager"].includes(scope!.access(project)));
      try {
        projects = await targetProjects(route, request, args[0] as Context | undefined);
        if (projects.some(project => !permitted(project)) || (!projects.length && !collection)) return workspaceDenied();
        scope = requestWorkspaceScope(request);
        if (!scope || projects.some(project => !permitted(project))) return workspaceDenied();
      } catch (error) {
        if (error instanceof ViewValidationError && error.status === 413) {
          return NextResponse.json({ error: "attachment request is too large", code: error.code, delivery: "refused" }, { status: 413 });
        }
        return unavailable();
      }
      try {
        const before = read ? scopeSignature(scope) : null;
        const response = await invoke(request, ...args);
        if (read && before !== scopeSignature(requestWorkspaceScope(request))) {
          await response.body?.cancel();
          return workspaceDenied("route-response-authority");
        }
        return response;
      }
      catch (error) { if (error instanceof WorkspaceRefusal) return workspaceDenied(); throw error; }
    })();
  };
  return Object.assign(wrapped, handler) as unknown as F;
}

function scopeSignature(scope: Scope | null): string {
  return JSON.stringify(scope ? [scope.memberId, scope.owner, scope.workspaces.map(workspace => workspace.id), scope.projectFilter] : null);
}

function unavailable(): NextResponse {
  return NextResponse.json({ error: "workspace authorization unavailable", code: "team_store_unavailable" }, { status: 503 });
}

export class WorkspaceRefusal extends Error {}

/** The stored images this caller may read or attach: those of the projects they
 * reach, as the gate reads them for this method, and their own uploads. null is
 * no limit, which is what the owner and an install without a team have. */
export function limitedImageReach(request: NextRequest): ImageReach | null {
  const scope = requestWorkspaceScope(request);
  if (!scope || scope.owner) return null;
  const read = ["GET", "HEAD"].includes(request.method);
  return {
    uploader: composerUploadOwner(teamActor(request)),
    allows: project => read ? scope.access(project) !== "none" : scope.canAct(project),
  };
}

/** Whether the caller may still act in the project an upload names. The gate
 * admits an upload before its body arrives, which takes as long as the network
 * does, so the handler asks again before it publishes anything. */
export function uploadProjectAllowed(request: NextRequest): boolean {
  const scope = requestWorkspaceScope(request);
  if (!scope || scope.owner) return true;
  const named = new URL(request.url).searchParams.getAll("project");
  return named.length > 0 && named.every(project => scope.canAct(project));
}

export function assertWorkspaceReadProject(request: Request, project: string): void {
  const scope = requestWorkspaceScope(request);
  if (scope && scope.access(project) === "none") throw new WorkspaceRefusal("workspace access denied");
}

export function assertWorkspaceProject(request: Request, project: string | null | undefined): void {
  const scope = requestWorkspaceScope(request);
  if (scope && !scope.canAct(project)) throw new WorkspaceRefusal("workspace access denied");
}
