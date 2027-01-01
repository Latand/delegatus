import { publicProvisioningPipeline } from "@/lib/pipelines/provisioningRecord";
import { finishedWorkIndex } from "@/lib/attention/finishedWork";
import { withFinishedAttention } from "@/lib/attention/finishedAttention";
import { stateWriteHealth } from "@/lib/state/diskFull";
import { boardSummary } from "@/lib/boardSummary";
import { boardSeatRefs, storedLaneRevision } from "@/lib/boardSummaryInputs";
import { withPrototypeReviewSummaries, withoutPrototypeReviews, prototypeReviewNotices, seatDecisionNotices, withNoticeTimers } from "@/lib/prototypeReview/read";
import { runsElsewhere } from "@/lib/links/linked";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { NextResponse } from "next/server";

import { listFilesWithProjectCatalog, pinnedPathsFor } from "@/lib/scanner";
import { ctxFor } from "@/lib/scanner/context";
import { overlayAttentionDismissals } from "@/lib/attention/dismissals";
import { overlayAttentionRoutes, productionRoutingSources } from "@/lib/attention/routeOverlay";
import { waitingRoundIds } from "@/lib/attention/routing";
import { overlayBridgeAsks } from "@/lib/bridge/asks";
import { seatIdentityResolver } from "@/lib/bridge/seatIdentity";
import { bridgeAsksForSeats } from "@/lib/bridge/service";
import { pinnedIdentityEntries } from "@/lib/scanner/pinRideAlong";
import { identityAlive, livenessProbe } from "@/lib/agent/accountLiveness";
import { conversationLineageMarkers } from "@/lib/agent/lineageMarkers";
import {
  prepareAgentRegistry,
  readOnlyConversationLookupFromSnapshot,
  type AgentRegistryEntry,
  type RegistryFile,
} from "@/lib/agent/registry";
import { projectLaunchConversations } from "@/lib/agent/spawnProjection";
import { registryRowProjection, registryRowsMatching, type RegistryRowProjector } from "@/lib/agent/sqliteRegistryStore";
import { readOrchestratorSeatFile } from "@/lib/orchestrator/seats";
import { orchestratorMandateDeliveries, SPAWN_CLIENT_MESSAGE_PREFIX } from "@/lib/runtime/deliveredMessageOccurrences";
import type { MandateDelivery } from "@/lib/runtime/messageOrigin";
import { conversationCatalogSnapshot } from "@/lib/scanner/conversationCatalog";
import { pidAlive, readPpid } from "@/lib/scanner/process";
import { repositoryForProjectRoot } from "@/lib/projects/git";
import { reviewOutcomeFor } from "@/lib/review/reviewOutcome";
import { overlayPromptDisplayTitles, projectDisplayName, projectTitle, readableProjectName } from "@/lib/displayNames";
import { projectNamer, type ProjectNamer } from "@/lib/projects/projectName";
import { presentationName, projectPresentationSnapshot } from "@/lib/projects/presentation";
import { projectAliasSnapshot } from "@/lib/projects/aliases";
import { projectCurationSnapshot } from "@/lib/projects/curation";
import { isCanonicalProjectId, isRepositoryProjectId, projectIdentityFromRepositoryRoot, UNRESOLVED_PROJECT, UNRESOLVED_PROJECT_NAME } from "@/lib/projects/identity";
import { projectRestoredFlows } from "@/lib/reviewHistory/visibility";
import type { Pipeline } from "@/lib/pipelines/types";
import { forgeCacheView } from "@/lib/forge/cache";
import { withBoardPublication, workLinksForBoard } from "@/lib/forge/resolve";
import { pathForPanePid, reconcileTasks } from "@/lib/tasks/reconcile";
import { projectSupersededTaskHandoffs } from "@/lib/tasks/supersedence";
import { reportRunIdFromAttemptId, TELEGRAM_REPORT_PROJECT } from "@/lib/telegram/reportLineage";
import { projectRateLimitReadModel } from "@/lib/rateLimit";
import { readAuthorshipEvidence } from "@/lib/reaperAuthorship";
import { projectStructuredFileLiveness } from "@/lib/runtime/livenessProjection";
import { overlayLineageProjectAffinity } from "@/lib/session/projectAffinity";
import { resolveProjectAttribution } from "@/lib/session/projectResolution";
import { overlayRoleSessionTitles } from "@/lib/session/roleTitles";
import { overlaySessionTitles, registryProjectionForSnapshot } from "@/lib/session/titleProjection";
import { claudeProjectRootFor, codexSessionRootFor } from "@/lib/scanner/roots";
import { projectInfoFromCwd, projectRootForCwd } from "@/lib/scanner/describe";
import { projectDirectoryFallbacks } from "@/lib/scanner/projectDirectories";
import type { FilesResponse, ProjectCatalogEntry, StuckDelivery } from "@/lib/types";
import { stateDir } from "@/lib/configDir";
import { readStorageIncidents } from "@/lib/state/durability";
import { filesResponseDependencies } from "./dependencies";

// The worker returns string metadata. Keep these private totals separate
// from the public Server-Timing marks, some of which cover mixed work.
export type FilesBuildTiming = { storesMs?: string; assembleMs?: string; jsonMs?: string };

interface FilesRouteDependencies {
  buildTiming?: FilesBuildTiming;
  /** Selected by the HTTP boundary before entering the projection cache. */
  secretRequestNotices?: FilesResponse["secretRequestNotices"];
  /** Transport encoding runs on the owned projected values, before JSON. */
  encode?: (data: FilesResponse) => { body: string; etag: string };
  /** Filled with the transcripts and processes the rows' activity was read from. */
  liveness?: import("@/lib/runtime/livenessWitness").LivenessWitness;
  listFilesWithProjectCatalog: (
    selectedProject: string | undefined,
    pinnedPath: string | undefined,
  ) => Promise<Awaited<ReturnType<typeof listFilesWithProjectCatalog>> & { pinOverlayPaths?: string[] }>;
}

function projectedProjectCatalog(
  fallback: ProjectCatalogEntry[],
  snapshot: RegistryFile,
): ProjectCatalogEntry[] {
  const source = conversationCatalogSnapshot();
  if (!source.length) return fallback;
  /* The same per-conversation attribution the title projection computes; the
     shared per-revision projection replaces a second sweep over every
     conversation (issue #798). */
  const { projectByPath, projectMetadataByPath, archivedPaths } = registryProjectionForSnapshot(snapshot);
  const groups = new Map<string, ProjectCatalogEntry>();
  const fallbackMetadata = new Map(fallback.map((entry) => [entry.project, entry] as const));
  for (const entry of source) {
    if (archivedPaths.has(entry.path)) continue;
    const project = projectByPath.get(entry.path) ?? entry.project;
    const metadata = fallbackMetadata.get(project) ?? fallbackMetadata.get(entry.project);
    const projectedMetadata = projectMetadataByPath.get(entry.path);
    const group = groups.get(project) ?? {
      project,
      displayName: projectedMetadata?.displayName ?? metadata?.displayName ?? entry.projectName,
      smt: 0,
      conversations: 0,
    };
    group.smt = Math.max(group.smt, entry.mtime);
    group.conversations += 1;
    const projectRoot = projectedMetadata?.projectRoot ?? metadata?.projectRoot;
    if (!group.projectRoot && projectRoot) group.projectRoot = projectRoot;
    groups.set(project, group);
  }
  return [...groups.values()].sort((left, right) => right.smt - left.smt || left.project.localeCompare(right.project));
}

function resolveCatalogAlias(
  project: string,
  aliases: Readonly<Record<string, string>>,
): string {
  let current = project;
  if (!aliases[current] && !current.startsWith("-") && aliases[`-${current}`]) {
    current = `-${current}`;
  }
  const seen = new Set<string>();
  while (aliases[current] && !seen.has(current)) {
    seen.add(current);
    current = aliases[current]!;
  }
  return seen.has(current) ? project : current;
}

export function consolidateProjectCatalogByRepository(
  entries: readonly ProjectCatalogEntry[],
  aliases: Readonly<Record<string, string>> = {},
  displayNames: Readonly<Record<string, string>> = {},
  stabilize = true,
): {
  projectCatalog: ProjectCatalogEntry[];
  projectRemap: Map<string, string>;
} {
  const repositoryProjects = new Map<string, string>();
  const repositoryProjectsByDisplayName = new Map<string, Set<string>>();
  for (const entry of entries) {
    const identity = entry.projectRoot ? projectIdentityFromRepositoryRoot(entry.projectRoot) : null;
    const aliasedProject = resolveCatalogAlias(entry.project, aliases);
    /* Only repository-shaped identities participate in binding/display-name
       convergence — a directory group must never absorb (or be absorbed by)
       a repository project through a shared binding. */
    const displayCandidate = identity?.project
      ?? (isRepositoryProjectId(aliasedProject) ? aliasedProject : null);
    if (displayCandidate) {
      const displayName = (identity?.displayName
        ?? displayNames[displayCandidate]
        ?? entry.displayName
        ?? projectDisplayName(displayCandidate))
        .trim()
        .toLocaleLowerCase();
      const projects = repositoryProjectsByDisplayName.get(displayName) ?? new Set<string>();
      projects.add(displayCandidate);
      repositoryProjectsByDisplayName.set(displayName, projects);
    }
    if (!entry.repository) continue;
    const repository = entry.repository.toLowerCase();
    const candidate = identity?.project
      ?? (isRepositoryProjectId(aliasedProject) ? aliasedProject : null);
    if (candidate && (identity || !repositoryProjects.has(repository))) {
      repositoryProjects.set(repository, candidate);
    }
  }
  const uniqueRepositoryProjectByDisplayName = new Map(
    [...repositoryProjectsByDisplayName]
      .filter(([, projects]) => projects.size === 1)
      .map(([displayName, projects]) => [displayName, [...projects][0]!] as const),
  );
  const groups = new Map<string, Array<{ entry: ProjectCatalogEntry; aliasedProject: string }>>();
  for (const entry of entries) {
    const aliasedProject = resolveCatalogAlias(entry.project, aliases);
    const repository = entry.repository?.toLowerCase();
    const repositoryProject = repository ? repositoryProjects.get(repository) : null;
    const displayName = (displayNames[aliasedProject] ?? entry.displayName ?? projectDisplayName(aliasedProject))
      .trim()
      .toLocaleLowerCase();
    const displayNameProject = displayName === UNRESOLVED_PROJECT_NAME.toLocaleLowerCase()
      ? null
      : uniqueRepositoryProjectByDisplayName.get(displayName);
    /* A directory-derived project is a standing group of unrelated sessions
       that merely share a folder. One member carrying a repository binding
       (an MCP-bound session working on some repo) must never drag the whole
       folder group into that repository's project — the operator's entire
       home-directory history once vanished into the repo it was administering
       this way. Directory groups therefore always keep their own key; only
       repository-shaped identities converge through bindings. */
    const key = aliasedProject.startsWith("dir-")
      ? `project:${aliasedProject}`
      : repositoryProject || displayNameProject
        ? `project:${repositoryProject ?? displayNameProject}`
        : repository
          ? `repository:${repository}`
          : `project:${aliasedProject}`;
    const group = groups.get(key) ?? [];
    group.push({ entry, aliasedProject });
    groups.set(key, group);
  }
  const projectRemap = new Map<string, string>();
  const projectCatalog: ProjectCatalogEntry[] = [];
  for (const group of groups.values()) {
    /* A directory group keeps its directory identity even when a member's
       registry metadata carries a repository checkout as projectRoot (a
       session in a plain folder administering a repo records that root) —
       letting that root's identity name the group re-absorbs the folder
       into the repository project past the grouping-key guard above. */
    const directoryProject = group
      .find(({ aliasedProject }) => aliasedProject.startsWith("dir-") && isCanonicalProjectId(aliasedProject))
      ?.aliasedProject;
    const repositoryIdentity = directoryProject ? null : group
      .map(({ entry }) => entry.projectRoot ? projectIdentityFromRepositoryRoot(entry.projectRoot) : null)
      .find((identity) => identity !== null);
    const canonical = directoryProject
      ?? repositoryIdentity?.project
      ?? group.find(({ aliasedProject }) => isCanonicalProjectId(aliasedProject))?.aliasedProject
      ?? group[0]!.aliasedProject;
    for (const { entry } of group) projectRemap.set(entry.project, canonical);
    const preferred = group.find(({ aliasedProject }) => aliasedProject === canonical)?.entry ?? group[0]!.entry;
    const fallbackDisplayName = preferred.displayName === "Unresolved project" && canonical !== "project_unresolved"
      ? projectDisplayName(canonical)
      : preferred.displayName;
    projectCatalog.push({
      ...preferred,
      project: canonical,
      displayName: repositoryIdentity?.displayName ?? displayNames[canonical] ?? fallbackDisplayName,
      smt: Math.max(...group.map(({ entry }) => entry.smt)),
      conversations: group.reduce((total, { entry }) => total + entry.conversations, 0),
      projectRoot: preferred.projectRoot ?? group.find(({ entry }) => entry.projectRoot)?.entry.projectRoot,
      repository: preferred.repository ?? group.find(({ entry }) => entry.repository)?.entry.repository ?? null,
    });
  }
  projectCatalog.sort((left, right) => right.smt - left.smt || left.project.localeCompare(right.project));
  if (stabilize) {
    /* A persisted projection can recover a canonical repo key/root during the
       first pass. Legacy rows sharing that newly recovered display identity
       become provably mergeable only after that metadata exists. One bounded
       second pass reaches the fixed point without turning catalog projection
       into an unbounded alias walk. */
    const stabilized = consolidateProjectCatalogByRepository(projectCatalog, aliases, displayNames, false);
    for (const [source, target] of projectRemap) {
      projectRemap.set(source, stabilized.projectRemap.get(target) ?? target);
    }
    for (const [source, target] of stabilized.projectRemap) {
      if (!projectRemap.has(source)) projectRemap.set(source, target);
    }
    return { projectCatalog: stabilized.projectCatalog, projectRemap };
  }
  return { projectCatalog, projectRemap };
}

/* Whole-history passes read these narrow projections. Over a SQLite registry an
   archived version is projected once and kept, so a warm build no longer
   parses, normalizes and freezes every historical row on each pass (#2761). */
const RECEIPT_OWNERSHIP: RegistryRowProjector<"receipts", Pick<RegistryFile["receipts"][string], "conversationId" | "clientAttemptId">> = {
  id: "files-response.receipt-ownership.v1",
  collection: "receipts",
  project: (receipt) => ({ conversationId: receipt.conversationId, clientAttemptId: receipt.clientAttemptId }),
};
const CONVERSATION_SUPERSEDENCE: RegistryRowProjector<"conversations", { id: RegistryFile["conversations"][string]["id"]; supersededBy: RegistryFile["conversations"][string]["id"] | null }> = {
  id: "files-response.conversation-supersedence.v1",
  collection: "conversations",
  project: (conversation) => ({ id: conversation.id, supersededBy: conversation.supersededBy?.conversationId ?? null }),
};
const CONVERSATION_PATHS: RegistryRowProjector<"conversations", { generationPaths: string[]; continuityPaths: string[] }> = {
  id: "files-response.conversation-paths.v1",
  collection: "conversations",
  project: (conversation) => ({
    generationPaths: conversation.generations.map((generation) => generation.path),
    continuityPaths: [...conversation.continuityPaths],
  }),
};
/** Whether a delivery can still be owed; only those rows are read in full. */
const DELIVERY_OWED: RegistryRowProjector<"heldDeliveries", boolean> = {
  id: "files-response.delivery-owed.v1",
  collection: "heldDeliveries",
  project: (delivery) => delivery.state === "held" || delivery.state === "assigned" || delivery.state === "delivery-uncertain",
};

const CONVERSATION_ACCOUNT_HOSTS: RegistryRowProjector<"conversations", Pick<RegistryFile["conversations"][string], "id" | "engine"> & { generations: Array<{ path: string; accountId: string | null }> }> = {
  id: "files-response.conversation-account-hosts.v1",
  collection: "conversations",
  project: (conversation) => ({
    id: conversation.id,
    engine: conversation.engine,
    generations: conversation.generations.map((generation) => ({ path: generation.path, accountId: generation.accountId })),
  }),
};
/** An entry the rate-limit read model could count as a live host. */
const ENTRY_HOST_CANDIDATE: RegistryRowProjector<"entries", boolean> = {
  id: "files-response.entry-host-candidate.v1",
  collection: "entries",
  project: (entry) => Boolean(entry.accountId) && ["starting", "live", "idle", "handoff"].includes(entry.status),
};

export async function buildFilesResponse(request: Request, dependencies: FilesRouteDependencies): Promise<NextResponse> {
  const routeDependencies = filesResponseDependencies();
  const timings: string[] = [];
  const started = performance.now();
  let timingMark = started;
  let storesMs = 0;
  const readStore = <T>(read: () => T): T => {
    const start = performance.now();
    try { return read(); }
    finally { storesMs += performance.now() - start; }
  };
  let traceMark = timingMark;
  const traceStep = (name: string) => {
    if (process.env.LLV_FILES_RESPONSE_TRACE !== "1") return;
    const now = performance.now();
    console.error(`[files projection trace] ${name} ${(now - traceMark).toFixed(1)}ms`);
    traceMark = now;
  };
  const markTiming = (name: string) => {
    const now = performance.now();
    const duration = now - timingMark;
    timings.push(`${name};dur=${duration.toFixed(1)}`);
    if (process.env.LLV_FILES_RESPONSE_TRACE === "1") {
      console.error(`[files projection] ${name} ${duration.toFixed(1)}ms`);
    }
    timingMark = now;
    return duration;
  };
  const url = new URL(request.url);
  const selectedProject = url.searchParams.get("project")?.trim() || undefined;
  const pinnedPath = url.searchParams.get("path")?.trim() || undefined;
  const { files, projectCatalog, pinOverlayPaths } = await dependencies.listFilesWithProjectCatalog(selectedProject, pinnedPath);
  storesMs += markTiming("files-source");
  // A projection worker opens its own connection before its first response.
  const registry = await prepareAgentRegistry(request.signal);
  const responsePinOverlayPaths = new Set(pinOverlayPaths ?? []);
  const visibilityPinnedPaths = new Set([...pinnedPathsFor(pinnedPath), ...responsePinOverlayPaths]);
  // A scan is a read model. Runtime reconciliation and notifications belong to
  // the external scheduler, keeping repeated GETs byte-stable for state files.
  const registrySnapshot = registry.readOnlySnapshot();
  storesMs += performance.now() - timingMark;
  traceStep("registry-snapshot");
  /* Ride-along identity for an explicit pin (#950). The scheme window is
     a board budget, so a conversation outside it — an older project, whatever
     the transcript's size — has no scanned row, and the «All conversations»
     click that asked for it BY PATH would find no card and report nothing. The
     pin sheds payload detail, never identity: these rows carry path, project,
     title, engine and activity, and the conversation id is attached with every
     other row's below. The pinned scan still runs and replaces them.

     This runs BEFORE the launch read-model below, so a pinned conversation
     that also carries a launch receipt is a materialized row by the time the
     projection asks: the launch folds into it as chips, exactly as it would
     for a scanned row, instead of projecting a second `spawn:` card beside it. */
  for (const entry of pinnedIdentityEntries(visibilityPinnedPaths, new Set(files.map((file) => file.path)))) {
    files.push(entry);
    responsePinOverlayPaths.add(entry.path);
  }
  traceStep("pin-ride-along");
  /* One launch read-model (issue #569): a launch either projects the
     conversation window itself (nothing materialized yet) or folds into the
     live conversation as transient chips — never both. */
  /* A launch a seat recorded carries a mandate: read the seat file once, and
     only when a launch has a prompt to attribute. An unreadable file leaves the
     launch as it was. */
  let seatMandates: ReadonlyMap<string, MandateDelivery> | null = null;
  const launchMandate = (launchId: string): MandateDelivery | undefined => {
    if (!seatMandates) {
      try {
        seatMandates = orchestratorMandateDeliveries(readOrchestratorSeatFile());
      } catch {
        seatMandates = new Map();
      }
    }
    return seatMandates.get(`${SPAWN_CLIENT_MESSAGE_PREFIX}${launchId}`);
  };
  const launchProjection = projectLaunchConversations(files, registrySnapshot, undefined, undefined, launchMandate);
  traceStep("launch-projection");
  files.push(...launchProjection.cards);
  for (const file of files) {
    const launch = launchProjection.facts.get(file.path);
    if (launch) file.launch = launch;
  }
  const conversationLookup = readOnlyConversationLookupFromSnapshot(registrySnapshot);
  traceStep("conversation-lookup");
  const conversationForPath = (pathname: string) => conversationLookup.conversationForPath(pathname);
  const filesByPath = new Map(files.map((file) => [file.path, file]));
  for (let index = 0; index < files.length; index += 1) {
    const child = files[index]!;
    const childConversation = conversationForPath(child.path);
    const current = childConversation?.generations.at(-1);
    if (!childConversation || current?.path !== child.path) continue;
    const rawParentId = registrySnapshot.lineageEdges[childConversation.id]?.parentConversationId
      ?? current.launchProfile.parentConversationId;
    if (!rawParentId) continue;
    const parentId = conversationLookup.canonicalConversationId(rawParentId);
    const parentConversation = registrySnapshot.conversations[parentId];
    const parentGeneration = parentConversation?.generations.at(-1);
    const parentPath = parentGeneration?.path;
    if (!parentConversation || !parentGeneration || !parentPath || filesByPath.has(parentPath)) continue;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(parentPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const rootPath = parentConversation.engine === "codex"
      ? codexSessionRootFor(parentPath)
      : claudeProjectRootFor(parentPath);
    const placeholder = {
      path: parentPath,
      root: parentConversation.engine === "codex" ? "codex-sessions" as const
        : parentConversation.engine === "copilot" ? "copilot-sessions" as const
          : parentConversation.engine === "antigravity" ? "antigravity-sessions" as const : "claude-projects" as const,
      name: rootPath ? path.relative(rootPath, parentPath) : path.basename(parentPath),
      /* Cross-project lineage stub: the foreign parent groups under ITS owning
         project (ownership → canonical cwd → profile hint), falling back to
         the child's project only when the parent has no attribution at all. */
      project: resolveProjectAttribution({
        projectOwnership: parentConversation.projectOwnership,
        cwd: parentGeneration.launchProfile.cwd,
        launchProfileProject: parentGeneration.launchProfile.project,
        fallbackProject: child.project,
      }).project ?? child.project,
      ...(parentConversation.projectOwnership ? { projectOwnership: { ...parentConversation.projectOwnership } } : {}),
      cwd: parentGeneration.launchProfile.cwd,
      projectRoot: parentGeneration.launchProfile.cwd ? projectRootForCwd(parentGeneration.launchProfile.cwd) : null,
      title: parentGeneration.launchProfile.title ?? path.basename(parentPath, path.extname(parentPath)),
      engine: parentConversation.engine,
      kind: "session",
      fmt: parentConversation.engine,
      parent: null,
      mtime: stat.mtimeMs / 1000,
      size: stat.size,
      activity: "idle" as const,
      activityReason: "lineage_placeholder",
      proc: null,
      pid: null,
      model: parentGeneration.launchProfile.model,
      launchModel: parentGeneration.launchProfile.model,
      effort: parentGeneration.launchProfile.effort,
      pendingQuestion: null,
      plan: parentGeneration.launchProfile.plan,
      goal: parentGeneration.launchProfile.goal,
      waitingInput: null,
    };
    files.push(placeholder);
    filesByPath.set(parentPath, placeholder);
    if (responsePinOverlayPaths.has(child.path)) responsePinOverlayPaths.add(parentPath);
  }
  traceStep("parent-closure");
  const scannedPaths = new Set(files.map((file) => file.path));
  /* Receipt-owned conversations (issue #339): a Viewer launch persists a spawn
     receipt against the conversation it created. Those carry `viewer`
     provenance even when the root has no parent edge. Computed once per
     response so the per-file projection stays O(1). */
  const receiptOwnedConversationIds = new Set<string>();
  /* The durable Telegram report-run marker (issue #1091) rides on the same
     receipts: the attempt id spells the run id, so a report run is recognisable
     from registry storage alone — no Daily Reports history file involved. */
  const telegramReportRuns = new Map<string, string>();
  for (const [, receipt] of registryRowProjection(registrySnapshot, RECEIPT_OWNERSHIP)) {
    const conversationId = conversationLookup.canonicalConversationId(receipt.conversationId);
    receiptOwnedConversationIds.add(conversationId);
    const reportRunId = reportRunIdFromAttemptId(receipt.clientAttemptId);
    if (reportRunId) telegramReportRuns.set(conversationId, reportRunId);
  }
  traceStep("receipt-owners");
  /* Supersedence lineage (issue #383): the reverse edge map gives each chain
     tail its immediate predecessor and its round number (chain depth + 1),
     bounded so a malformed chain can never hang the scan. */
  const supersedencePredecessors = new Map<string, string>();
  for (const [, candidate] of registryRowProjection(registrySnapshot, CONVERSATION_SUPERSEDENCE)) {
    if (!candidate.supersededBy) continue;
    const successorId = conversationLookup.canonicalConversationId(candidate.supersededBy);
    if (successorId !== candidate.id && !supersedencePredecessors.has(successorId)) {
      supersedencePredecessors.set(successorId, candidate.id);
    }
  }
  traceStep("supersedence-index");
  const supersedenceRound = (conversationId: string): number => {
    let round = 1;
    const seen = new Set<string>([conversationId]);
    let current = supersedencePredecessors.get(conversationId);
    while (current && !seen.has(current) && round < 64) {
      seen.add(current);
      round += 1;
      current = supersedencePredecessors.get(current);
    }
    return round;
  };
  const owedDeliveries = new Map<string, StuckDelivery>();
  for (const [key, owed] of registryRowProjection(registrySnapshot, DELIVERY_OWED)) {
    if (!owed) continue;
    const delivery = registrySnapshot.heldDeliveries[key]!;
    if (delivery.command.origin?.kind === "agent") continue;
    if (delivery.state !== "held" && delivery.state !== "assigned" && delivery.state !== "delivery-uncertain") continue;
    const conversationId = conversationLookup.canonicalConversationId(delivery.conversationId);
    const current = owedDeliveries.get(conversationId);
    if (current && current.since <= delivery.createdAt) continue;
    owedDeliveries.set(conversationId, {
      since: delivery.createdAt,
      attempts: delivery.attempts,
      state: delivery.state,
      origin: delivery.command.origin,
    });
  }
  for (const file of files) {
    if (file.engine !== "claude" && file.engine !== "codex" && file.engine !== "copilot" && file.engine !== "antigravity") continue;
    if (file.spawn) continue;
    const conversation = conversationForPath(file.path);
    if (!conversation || conversation.engine !== file.engine) continue;
    const generation = conversation.generations.find((item) => item.path === file.path);
    const generationIndex = conversation.generations.findIndex((item) => item.path === file.path);
    const latest = conversation.generations.at(-1);
    file.conversationId = conversation.id;
    if (generationIndex >= 0) file.generation = generationIndex + 1;
    const lineage = conversationLineageMarkers(registrySnapshot, conversationLookup, conversation, file.path);
    if (lineage.migratedTo) file.migratedTo = lineage.migratedTo;
    if (latest?.path === file.path && conversation.generations.length > 1) {
      const predecessor = conversation.generations.at(-2);
      file.predecessorPath = predecessor?.path;
      file.predecessorLabel = predecessor?.accountId ?? undefined;
    }
    if (latest?.path === file.path) {
      const registryEntry = generation
        ? registrySnapshot.entries[`${file.engine}:${generation.id}`]
        : undefined;
      /* #2215: a structured host's unanswered tool permission request, which
         no screen scrape can see, is what the Needs-you item is built from. */
      const permission = registryEntry?.status !== "dead" && !conversation.supersededBy
        ? registryEntry?.structuredHost?.pendingPermissions?.[0] ?? null
        : null;
      if (permission) file.pendingPermission = permission;
      const memoryKill = !conversation.supersededBy ? registryEntry?.structuredHost?.memory?.lastKill : null;
      if (memoryKill) file.memoryKill = { at: memoryKill.at, limitBytes: memoryKill.limitBytes, limit: memoryKill.limit, fatal: memoryKill.fatal };
      if (!conversation.supersededBy && registryEntry?.structuredHost) {
        const memory = registryEntry.structuredHost.memory;
        file.memoryCap = memory?.cap ?? (memory
          ? { limitBytes: memory.limitBytes, requestedBytes: null, source: "automatic", clamped: false, enforced: true }
          : { limitBytes: null, requestedBytes: null, source: "automatic", clamped: false, enforced: false });
      }
      if (registryEntry?.status === "dead" && file.pid === null) {
        file.activity = Date.now() / 1000 - file.mtime < 900 ? "recent" : "idle";
        file.activityReason = "registry_terminal";
        file.proc = "killed";
        file.authoritativeTurn = {
          state: "terminal",
          source: "lifecycle",
          terminalAt: registryEntry.updatedAt,
        };
      }
      /* Terminal supersedence demotion (issue #383): a retired round never
         projects working/waiting or a stale attention signal — it folds into
         round history while the successor carries the live card. Fail-open:
         with no materialized successor generation the card keeps today's
         dead-host rendering instead of hiding behind a dangling link. */
      if (conversation.supersededBy) {
        /* `conversationLineageMarkers` names the successor only once it has a
           generation, and resolves the live chain end for navigation. */
        if (lineage.supersededBy) {
          file.supersededBy = lineage.supersededBy;
          file.activity = "idle";
          file.activityReason = "superseded";
          file.proc = "killed";
          file.authoritativeTurn = {
            state: "terminal",
            source: "lifecycle",
            terminalAt: conversation.supersededBy.at,
          };
          file.pendingQuestion = null;
          file.waitingInput = null;
          delete file.rateLimit;
        }
      } else {
        const predecessorId = supersedencePredecessors.get(conversation.id);
        if (predecessorId) {
          file.continues = {
            conversationId: predecessorId,
            path: registrySnapshot.conversations[predecessorId]?.generations.at(-1)?.path ?? null,
            round: supersedenceRound(conversation.id),
          };
        }
      }
      const profile = latest.launchProfile;
      file.title = profile.title ?? file.title;
      const telegramReportRunId = telegramReportRuns.get(conversation.id);
      const attributed = resolveProjectAttribution({
        projectOwnership: conversation.projectOwnership,
        cwd: profile.cwd,
        launchProfileProject: profile.project,
        fallbackProject: file.project,
      });
      /* The durable report-run marker groups the run (#1091). A report run has
         no repository: it works in a neutral scratch directory, which every
         path below ownership would read as a project of its own, so the marker
         is what keeps the runs collected under the Telegram project — from
         registry evidence alone, with no Daily Reports history file involved.
         An explicit ownership record still outranks it: an operator who moved
         the card moved it. */
      file.project = attributed.source === "ownership" || !telegramReportRunId
        ? attributed.project ?? file.project
        : TELEGRAM_REPORT_PROJECT;
      if (conversation.projectOwnership) file.projectOwnership = { ...conversation.projectOwnership };
      const launchModel = profile.model ?? file.launchModel;
      if (launchModel !== file.launchModel) {
        file.launchModel = launchModel;
        /* The scan saw the API model. Reuse its bounded tail with the durable
           launch mode before projecting capacity, retaining runtime priority. */
        file.ctx = ctxFor(file);
      }
      file.effort = profile.effort ?? file.effort;
      file.goal = profile.goal ?? file.goal;
      file.plan = profile.plan ?? file.plan;
      const durableEdge = registrySnapshot.lineageEdges[conversation.id];
      /* Board provenance (issue #339): engine-native edges mark `engine`;
         viewer-spawn edges and receipt-owned roots mark `viewer`. Unattributed
         external roots stay undefined. */
      if (durableEdge?.source === "engine-native") {
        file.spawnOrigin = "engine";
      } else if (durableEdge?.source === "viewer-spawn" || receiptOwnedConversationIds.has(conversation.id)) {
        file.spawnOrigin = "viewer";
      }
      if (telegramReportRunId) file.telegramReport = { runId: telegramReportRunId };
      const memberships = registrySnapshot.memberships[conversation.id] ?? [];
      if (durableEdge || memberships.length) {
        file.durableLineage = {
          kind: durableEdge?.kind ?? "spawn",
          role: conversation.agentRole ?? durableEdge?.role ?? null,
          depth: conversation.delegationDepth,
          parentConversationId: durableEdge?.parentConversationId ?? profile.parentConversationId,
          /* Alias-canonical review subject (issue #325): an edge recorded
             against a provisional id must still resolve to the reviewed
             conversation's current card after registry alias repair. */
          reviewsConversationId: durableEdge?.reviewsConversationId
            ? conversationLookup.canonicalConversationId(durableEdge.reviewsConversationId)
            : null,
          memberships: memberships.map((membership) => ({
            kind: membership.kind,
            containerId: membership.containerId,
            role: membership.role,
            slot: membership.slot,
            stageId: membership.stageId,
            stageOrder: membership.stageOrder,
            round: membership.round,
            parentConversationId: membership.parentConversationId,
          })),
        };
      }
      /* Terminal verdict of a one-shot reviewer, parsed from its transcript
         tail (issue #325): direct reviews have no flow engine watching them, so
         the deck projection reads the verdict from this read-model field. */
      if (file.durableLineage?.role === "reviewer" && file.durableLineage.reviewsConversationId) {
        const outcome = reviewOutcomeFor(file);
        if (outcome) file.review = outcome;
      }
      const parentConversationId = durableEdge?.parentConversationId ?? profile.parentConversationId;
      if (parentConversationId) {
        const canonicalParentId = conversationLookup.canonicalConversationId(parentConversationId);
        const parentPath = registrySnapshot.conversations[canonicalParentId]?.generations.at(-1)?.path ?? null;
        if (parentPath && scannedPaths.has(parentPath)) {
          file.parent = parentPath;
          delete file.parentRemoved;
        } else if (!parentPath || !fs.existsSync(parentPath)) {
          file.parent = null;
          file.parentRemoved = { conversationId: canonicalParentId, path: parentPath };
        }
      }
    }
    /* The reservation follows the logical message across explicit retry, so
       the live card keeps the same attention identity and admission clock.
       Historical/superseded generations never raise the entry. */
    if (latest?.path === file.path && !conversation.supersededBy) {
      const owed = owedDeliveries.get(conversation.id);
      if (owed) file.stuckDelivery = owed;
    }
    if (conversation.switchHold && latest?.path === file.path) {
      file.switchHold = {
        targetAccountId: conversation.switchHold.accountId,
        reason: conversation.switchHold.reason,
        since: conversation.switchHold.at,
      };
    }
    if (conversation.reconfigure?.status === "applying" && latest?.path === file.path) {
      file.switchApplying = { operationId: conversation.reconfigure.operationId };
    }
    if (conversation.migration && conversation.migration.phase !== "committed") {
      const intent = registrySnapshot.migrationIntents[conversation.migration.intentId];
      const source = conversation.generations.at(-1);
      file.migration = {
        intentId: conversation.migration.intentId,
        trigger: intent?.origin === "auto" ? "quota" : "manual",
        phase: conversation.migration.phase,
        targetAccountId: conversation.migration.targetId,
        targetLabel: conversation.migration.targetId,
        sourceLabel: source?.accountId ?? undefined,
        heldDeliveries: registryRowsMatching(registrySnapshot, "heldDeliveries", "conversationId", conversation.id).filter((delivery) =>
          delivery.conversationId === conversation.id && delivery.state !== "delivered").length,
        failure: conversation.migration.error,
        revision: conversation.migration.revision,
      };
    }
  }
  await projectStructuredFileLiveness(files, registry, registrySnapshot, undefined, dependencies.liveness);
  traceStep("file-turn-liveness");
  traceStep("file-registry-overlay");
  markTiming("files-registry");
  /* Custom session titles (issue #33) are the last word on `title`. The shared
     projection runs after the registry has stamped `conversationId` and the
     launch profile, so an override filed under the stable conversation identity
     wins over the launch-profile title, the derived title, and everything
     downstream (cards, lists, attention, push). The pre-override title survives
     on `autoTitle`; the `renamable` flag is projected too so the client never
     imports the Node-only store. */
  const flowsStartedAt = performance.now();
  /* The scanner rows already carry canonical project roots/display names.
     Re-resolving every historical worktree cwd here costs tens of seconds on a
     cold worker and cannot improve this request-level metadata. */
  overlaySessionTitles(files, registrySnapshot, false);
  markTiming("files-session-titles");
  /* Durable project affinity: a Viewer-launched family whose root transcript
     recorded a bare directory above the repository its lineage works in (an
     orchestrator opened from a project board with cwd=$HOME) regroups under
     that repository's project. Pure over scan + registry lineage, so the
     grouping survives every refresh without rewriting transcripts; sessions
     with no such lineage are untouched. */
  overlayLineageProjectAffinity(files);
  markTiming("files-project-affinity");
  const storedFlows = routeDependencies.loadFlows();
  storesMs += markTiming("files-flow-store");
  const flows = projectRestoredFlows(storedFlows, files, {
    pinnedPaths: visibilityPinnedPaths,
    memberships: registrySnapshot.memberships,
  });
  markTiming("files-flow-restore");
  const storedTasks = routeDependencies.loadTasks();
  storesMs += markTiming("files-task-store");
  /* Human-authorship pin for the board's worker-class auto-collapse (issue
     #112): the reaper's sticky evidence (PR #125) marks any transcript that
     carries a real user message. Both authorship and fail-closed freshness span
     the WHOLE stable conversation — every native generation and continuity path,
     not just the current transcript and one predecessor. After a migration
     A → B → C a user message recorded on A must still pin C, and an unscanned
     predecessor must hold C unverified, or the owner's message would be lost the
     moment the historical entries leave the rendered board.
     `authorshipUnverified` fails the exemption CLOSED — a claude/codex worker the
     reaper has not scanned since its latest write (fresh owner message, cold
     start, or an unstamped generation) is pinned until a cycle confirms it, so a
     just-finished reviewer never collapses on stale evidence. The freshness is
     PATH-SCOPED (`scannedAt[path]`), not a single global cycle timestamp: a
     global stamp advances every cycle regardless of which paths were scanned, so
     a worker that exited before the reaper ever reached it would be falsely
     certified clean. A generation with no stamp stays unverified; an archived
     (out-of-scan) generation is immutable, so any stamp certifies it. */
  const conversationByPath = new Map<string, ReturnType<typeof CONVERSATION_PATHS.project>>();
  for (const [, conversation] of registryRowProjection(registrySnapshot, CONVERSATION_PATHS)) {
    for (const generationPath of conversation.generationPaths) conversationByPath.set(generationPath, conversation);
    for (const continuityPath of conversation.continuityPaths) conversationByPath.set(continuityPath, conversation);
  }
  const { userAuthoredPaths, scannedAt } = readStore(readAuthorshipEvidence);
  /* Live on-disk mtime probe, memoized per request. A clean stamp must be
     checked against the LIVE filesystem, not the scan snapshot's mtime: the
     files scan is a cache that a GET may reuse (scanCache) while a user appends a
     message, so a stamp taken before the append would look fresh against the
     stale cached mtime and falsely certify a now-owner-authored transcript. A
     `mtime` probe sees the append and re-pins it unverified. A CONFIRMED absence
     (ENOENT) means the transcript is gone — immutable and off the board — so the
     snapshot mtime stands. Any OTHER stat error (EACCES, EIO, transient
     exhaustion) leaves freshness UNKNOWN, and the hard exemption fails closed:
     unknown → unverified. Bounded — only paths that carry a stamp reach here. */
  type MtimeProbe = { kind: "mtime"; value: number } | { kind: "gone" } | { kind: "uncertain" };
  const mtimeProbes = new Map<string, MtimeProbe>();
  const probeMtime = (pathname: string): MtimeProbe => {
    const cached = mtimeProbes.get(pathname);
    if (cached) return cached;
    let probe: MtimeProbe;
    try {
      probe = { kind: "mtime", value: fs.statSync(pathname).mtimeMs / 1000 };
    } catch (error) {
      probe = (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "gone" } : { kind: "uncertain" };
    }
    mtimeProbes.set(pathname, probe);
    return probe;
  };
  for (const file of files) {
    if (file.engine !== "claude" && file.engine !== "codex") continue;
    const conversation = conversationByPath.get(file.path);
    const lineage = new Set<string>([file.path]);
    if (file.predecessorPath) lineage.add(file.predecessorPath);
    if (conversation) {
      for (const generationPath of conversation.generationPaths) lineage.add(generationPath);
      for (const continuityPath of conversation.continuityPaths) lineage.add(continuityPath);
    }
    if ([...lineage].some((pathname) => userAuthoredPaths.has(pathname))) {
      file.userAuthored = true;
      continue;
    }
    const unverified = [...lineage].some((pathname) => {
      const stamp = scannedAt.get(pathname);
      if (stamp === undefined) return true;
      const probe = probeMtime(pathname);
      if (probe.kind === "uncertain") return true; // fail closed on an unreadable transcript
      if (probe.kind === "mtime") return stamp < probe.value;
      /* Confirmed gone: immutable, so the last-known snapshot mtime certifies it. */
      const cachedMtime = filesByPath.get(pathname)?.mtime;
      return cachedMtime !== undefined && stamp < cachedMtime;
    });
    if (unverified) file.authorshipUnverified = true;
  }
  markTiming("files-authorship");
  const tasks = reconcileTasks(files, storedTasks, {
    pathForPanePid: (panePid, entries) => pathForPanePid(entries, panePid, readPpid),
    panePidAlive: pidAlive,
    conversationIdForPath: (pathname) => conversationLookup.conversationForPath(pathname)?.id ?? null,
    canonicalConversationId: (conversationId) => conversationId.startsWith("conversation_")
      ? conversationLookup.canonicalConversationId(conversationId as `conversation_${string}`)
      : null,
    pathForConversationId: (conversationId) => conversationId.startsWith("conversation_")
      ? conversationLookup.conversation(conversationId as `conversation_${string}`)?.generations.at(-1)?.path ?? null
      : null,
  });
  /* Task-deck absorption for supersedence chains (issue #383): tasks assigned
     to a retired round also project a handoff assignment for the live chain
     end, so the successor joins the same deck. Read-model overlay only — the
     durable task store is never mutated by a scan. */
  tasks.tasks = projectSupersededTaskHandoffs(
    tasks.tasks,
    registrySnapshot.conversations,
    (conversationId) => conversationId.startsWith("conversation_")
      ? conversationLookup.canonicalConversationId(conversationId as `conversation_${string}`)
      : conversationId,
  );
  let workflows = routeDependencies.filterWorkflowsForFileScan(readStore(() => routeDependencies.loadWorkflows()), files);
  /* The pipelines store fails closed on malformed or future-schema state
     (both viewer instances share one config dir, so skew is a normal
     condition) — that must degrade to "pipelines unavailable", never take
     the whole files poll down with it. */
  const summaryRead = new URL(request.url).searchParams.get("view") === "summary";
  const laneRevisions = new Map<string, string>();
  let pipelines: Pipeline[] = [];
  let terminalPipelines: Pipeline[] = [];
  let terminalOwnershipComplete = true;
  let pipelinesError: string | undefined;
  try {
    /* A GET never takes the pipeline lock and never persists (issue #798). */
    const loaded = readStore(() => routeDependencies.loadPipelinesForProjection(summaryRead
      ? source => laneRevisions.set(source.id, storedLaneRevision(source)) : undefined));
    pipelines = routeDependencies.filterPipelinesForFileScan(loaded, files, {
      pinnedPaths: visibilityPinnedPaths,
      memberships: registrySnapshot.memberships,
    });
    terminalPipelines = loaded;
    try {
      const archivedOwnerIds = new Set<string>();
      for (const file of files) {
        for (const membership of file.durableLineage?.memberships ?? []) {
          if (membership.kind === "pipeline") archivedOwnerIds.add(membership.containerId);
        }
        const conversationId = file.conversationId?.startsWith("conversation_")
          ? conversationLookup.canonicalConversationId(file.conversationId as `conversation_${string}`)
          : null;
        for (const membership of conversationId ? registrySnapshot.memberships[conversationId] ?? [] : []) {
          if (membership.kind === "pipeline") archivedOwnerIds.add(membership.containerId);
        }
      }
      const activeIds = new Set(loaded.map(pipeline => pipeline.id));
      const archivedIds = [...archivedOwnerIds].filter(id => !activeIds.has(id));
      terminalPipelines = [...loaded, ...readStore(() => routeDependencies.loadArchivedPipelinesForOwnership(archivedIds))];
    } catch (error) {
      terminalOwnershipComplete = false;
      console.error("[files] archived pipeline ownership unreadable; finished attention is unverified", error);
    }
  } catch (error) {
    terminalOwnershipComplete = false;
    pipelinesError = error instanceof Error ? error.message : "pipeline registry unreadable";
    console.error("[files] pipelines store unreadable; serving without pipelines", error);
  }
  /* Role titles (issue #325) and the returned flow read model consume the same
     request-level flow read as the pipeline sync overlay above. A controller
     advance during the earlier scan can therefore never mix deck/annotation
     generation N with parent generation N+1. Explicit user titles keep final
     precedence. */
  overlayRoleSessionTitles({ files, flows, tasks: storedTasks, conversationAliases: registrySnapshot.conversationAliases });
  overlayPromptDisplayTitles(files);
  markTiming("files-role-titles");
  timings.push(`files-flows;dur=${(performance.now() - flowsStartedAt).toFixed(1)}`);
  markTiming("files-stores");
  const projectsStartedAt = performance.now();
  const hostProbe = livenessProbe();
  /* The read model walks every conversation and entry. It reads their hosting
     identity through projections, and full rows only for entries that can
     hold a live host (#2761). */
  const rateLimitSnapshot = {
    conversations: Object.fromEntries(registryRowProjection(registrySnapshot, CONVERSATION_ACCOUNT_HOSTS)),
    entries: Object.fromEntries(registryRowProjection(registrySnapshot, ENTRY_HOST_CANDIDATE)
      .flatMap(([key, candidate]) => candidate ? [[key, registrySnapshot.entries[key]!]] : [])),
    quotaObservations: registrySnapshot.quotaObservations,
  };
  const projected = projectRateLimitReadModel(
    files,
    flows,
    rateLimitSnapshot,
    Date.now(),
    (entry) => {
      const fullEntry = entry as AgentRegistryEntry;
      return identityAlive(fullEntry.structuredHost?.process, hostProbe);
    },
  );
  markTiming("files-project-rate-limits");
  let effectiveProjectCatalog = projectedProjectCatalog(projectCatalog, registrySnapshot);
  const projectAliases = readStore(projectAliasSnapshot);
  /* Operator-created projects (rail "create project"): catalog rows with zero
     conversations until real sessions land in their root, at which point the
     scanned entry carries the same minted identity and wins this guard. */
  const curation = readStore(projectCurationSnapshot);
  {
    const known = new Set(effectiveProjectCatalog.map((entry) => resolveCatalogAlias(entry.project, projectAliases.aliases)));
    for (const manual of curation.manualProjects) {
      const project = resolveCatalogAlias(manual.project, projectAliases.aliases);
      if (known.has(project)) continue;
      known.add(project);
      effectiveProjectCatalog.push({
        project,
        displayName: manual.displayName,
        projectRoot: manual.root,
        smt: manual.createdAt,
        conversations: 0,
      });
    }
  }
  /* GitHub repository identity for readiness issue links (issue #290): cached
     per project root from local .git/config, nullable on any failure. */
  for (const entry of effectiveProjectCatalog) {
    entry.repository = entry.projectRoot ? repositoryForProjectRoot(entry.projectRoot) : null;
  }
  const consolidated = consolidateProjectCatalogByRepository(
    effectiveProjectCatalog,
    projectAliases.aliases,
    projectAliases.displayNames,
  );
  effectiveProjectCatalog = consolidated.projectCatalog;
  const remapProject = (project: string): string => consolidated.projectRemap.get(project) ?? project;
  projected.files = projected.files.map((file) => ({ ...file, project: remapProject(file.project) }));
  projected.flows = projected.flows.map((flow) => ({ ...flow, project: remapProject(flow.project) }));
  pipelines = pipelines.map((pipeline) => ({ ...pipeline, project: remapProject(pipeline.project) }));
  workflows = workflows.map((workflow) => ({ ...workflow, project: remapProject(workflow.project) }));
  let boardTasks = tasks.tasks.map((task) => ({ ...task, project: remapProject(task.project) }));
  // A task without a transcript still needs a board. Account for tasks
  // before the board summary leaves out older completed rows.
  const byProject = new Map(effectiveProjectCatalog.map(entry => [entry.project, entry]));
  for (const task of boardTasks) {
    if (!task.project) continue;
    const entry = byProject.get(task.project);
    if (entry) entry.hasTasks = true;
    else {
      const row: ProjectCatalogEntry = { project: task.project, smt: Date.parse(task.createdAt) / 1000 || 0, conversations: 0, hasTasks: true };
      byProject.set(task.project, row);
      effectiveProjectCatalog.push(row);
    }
  }
  const projectNames = new Map(effectiveProjectCatalog.map((entry) => [entry.project, entry.displayName] as const));
  for (const file of projected.files) {
    file.projectName = projectNames.get(file.project) ?? file.projectName;
    if (file.project === "project_unresolved") file.projectUnresolved = true;
  }
  markTiming("files-project-catalog");
  /* The orchestrator seat's open decision requests (issue #1168). The bridge
     report log had exactly one reader — the voice gateway — so a `blocked` or
     `question` report reached the operator only if that channel happened to be
     up. Stamped here, on the seat's own row, it becomes an ordinary hard block
     in the attention queue. `bridgeAsksForSeats` fails closed on its own, so an
     unreadable log costs the ask and never this poll. */
  overlayBridgeAsks(
    projected.files,
    bridgeAsksForSeats({
      canonicalConversationId: seatIdentityResolver(conversationLookup.canonicalConversationId),
    }),
  );
  markTiming("files-bridge-asks");
  /* Needs-you dismissals (docs/design/needs-attention.md §5): each
     conversation's record on its own entries, which the reason model compares
     with the reason it would otherwise flag. */
  overlayAttentionDismissals(projected.files);
  storesMs += markTiming("files-attention-dismissals");
  const finished = finishedWorkIndex(boardTasks, terminalPipelines, seatIdentityResolver(conversationLookup.canonicalConversationId), [], terminalOwnershipComplete);
  /* The task column receives the same terminal ownership projection as the
     conversation card. Visible pipelines may omit a closed or archived owner,
     so leaving this derivation to the client would keep the task assigned. */
  boardTasks = boardTasks.map(task => ({ ...task, status: finished.taskStatus(task) }));
  projected.files = projected.files.map(file => withFinishedAttention(file, Date.now() / 1000, finished));
  markTiming("files-finished-attention");
  /* Who answers each wait (docs/design/attention-auto-resolve.md): a worker's
     ask, a parked lane and a stopped merge go to the project's designated seat
     first, and the operator's list keeps what is theirs. Read after every
     source above, so the stamp names the reason the board will draw. A wait
     the seat escalated stays on its decision form while the form waits, as
     the board draws it: undecided, undismissed, the task's newest round. */
  const summarizedTasks = withPrototypeReviewSummaries(boardTasks);
  const seatDecisions = readStore(seatDecisionNotices);
  overlayAttentionRoutes(projected.files, pipelines, waitingRoundIds(summarizedTasks, seatDecisions), Date.now() / 1000,
    productionRoutingSources(seatIdentityResolver(conversationLookup.canonicalConversationId)));
  markTiming("files-attention-routes");
  const visibleProjects = [
    ...projected.files.map((file) => file.project),
    ...effectiveProjectCatalog.map((entry) => entry.project),
    ...projected.flows.map((flow) => flow.project),
    ...pipelines.map((pipeline) => pipeline.project),
    ...workflows.map((workflow) => workflow.project),
    ...boardTasks.map((task) => task.project),
  ];
  /* Explicit project attribution can leave a foreign repository root on a
     catalog row. Keep roots the scanner resolves back into that project. */
  const projectCwds = Object.fromEntries(
    effectiveProjectCatalog
      .filter((entry): entry is ProjectCatalogEntry & { projectRoot: string } =>
        typeof entry.projectRoot === "string" && projectInfoFromCwd(entry.projectRoot)?.project === entry.project)
      .map((entry) => [entry.project, entry.projectRoot]),
  );
  const missingProjectCwds = [...new Set(visibleProjects)].filter((project) => !projectCwds[project]);
  if (missingProjectCwds.length) {
    Object.assign(projectCwds, projectDirectoryFallbacks(missingProjectCwds));
  }
  markTiming("files-project-cwds");
  const projectsFinishedAt = performance.now();
  timings.push(`files-projects;dur=${(projectsFinishedAt - projectsStartedAt).toFixed(1)}`);
  timingMark = projectsFinishedAt;
  const registryDiagnostics = readStore(() => registry.storageDiagnostics());
  const registryHealth = {
    backendMode: registryDiagnostics.backendMode,
    revision: registryDiagnostics.revision,
    mirrorRevision: registryDiagnostics.mirrorRevision,
    transactionCount: registryDiagnostics.transactionCount,
    writerWaitP95Ms: registryDiagnostics.writerWaitP95Ms,
    transactionP95Ms: registryDiagnostics.transactionP95Ms,
    mirrorCheckpointAtMs: registryDiagnostics.mirrorCheckpointAtMs,
    mirrorDirty: registryDiagnostics.mirrorDirty,
  };
  const storageIncidents = readStore(() => readStorageIncidents(stateDir()));
  const effectiveProjectAliases = { ...projectAliases.aliases };
  for (const [source, target] of consolidated.projectRemap) {
    delete effectiveProjectAliases[target];
    if (source !== target) effectiveProjectAliases[source] = target;
  }
  const projectDisplayNames = { ...projectAliases.displayNames };
  for (const entry of effectiveProjectCatalog) {
    if (entry.displayName?.trim()) projectDisplayNames[entry.project] = entry.displayName;
  }
  for (const file of projected.files) {
    const projectName = file.projectName?.trim();
    if (projectName && (projectName !== UNRESOLVED_PROJECT_NAME || file.project === UNRESOLVED_PROJECT)) {
      projectDisplayNames[file.project] = projectName;
    }
  }
  for (const [project, cwd] of Object.entries(projectCwds)) {
    const info = projectInfoFromCwd(cwd);
    if (info?.project === project) projectDisplayNames[project] = info.displayName;
  }
  /* The operator's chosen name outlives every derived label, including the
     repository-derived one once sessions exist in the created project. */
  for (const manual of curation.manualProjects) {
    const project = remapProject(resolveCatalogAlias(manual.project, projectAliases.aliases));
    projectDisplayNames[project] = manual.displayName;
    const entry = byProject.get(project);
    if (entry) {
      entry.registered = true;
      entry.displayName = manual.displayName;
    }
  }
  const presentation = readStore(projectPresentationSnapshot);
  const presentedCatalogProjects = new Set<string>();
  for (const entry of effectiveProjectCatalog) {
    if (!presentation[entry.project]?.name) continue;
    entry.displayName = presentationName(presentation[entry.project], projectDisplayNames[entry.project] ?? entry.displayName ?? entry.project, entry.projectRoot);
    projectDisplayNames[entry.project] = entry.displayName;
    presentedCatalogProjects.add(entry.project);
  }
  for (const [project, entry] of Object.entries(presentation)) {
    if (!entry.name || presentedCatalogProjects.has(project)) continue;
    projectDisplayNames[project] = presentationName(entry, projectDisplayNames[project] ?? project, projectCwds[project]);
  }
  for (const file of projected.files) {
    if (presentation[file.project]?.name) file.projectName = projectDisplayNames[file.project] ?? file.projectName;
  }
  /* What the board's own sources left unnamed takes the one server rule: the
     recorded remote, then the folder. A project nothing names keeps no entry,
     so the client says "Unnamed project" in its reader's language. */
  let namer: ProjectNamer | null = null;
  const named = new Map<string, string>();
  for (const project of new Set([...visibleProjects, ...Object.keys(projectDisplayNames)])) {
    if (!project || projectTitle(project, projectDisplayNames[project])) continue;
    const folder = projectCwds[project];
    const name = (namer ??= projectNamer()).name(project) ?? readableProjectName(folder && path.basename(folder));
    if (name) named.set(project, projectDisplayNames[project] = name);
    else delete projectDisplayNames[project];
  }
  for (const entry of effectiveProjectCatalog) entry.displayName = named.get(entry.project) ?? entry.displayName;
  for (const file of projected.files) if (named.has(file.project)) file.projectName = named.get(file.project);
  const archivedProjects = Object.keys(presentation).filter(project => presentation[project]?.archived?.value);
  const crownedProjects = [...new Set(
    curation.crowned.map((project) => remapProject(resolveCatalogAlias(project, projectAliases.aliases))),
  )];
  const forge = forgeCacheView();
  const fullWorkLinks = workLinksForBoard(pipelines, boardTasks, forge);
  const publicPipelines = pipelines.map(pipeline => {
    const links = fullWorkLinks.pipelines[pipeline.id];
    return publicProvisioningPipeline(links ? withBoardPublication(pipeline, forge, links) : pipeline);
  });
  const agentRead = request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER);
  const responseTasks = agentRead ? withoutPrototypeReviews(boardTasks) : summarizedTasks;
  const noticeRows = agentRead ? [] : withNoticeTimers(
    prototypeReviewNotices(boardTasks.filter(task => !runsElsewhere(task)), seatDecisions), boardTasks,
  );
  /* The board summary (docs/design/board-cold-load-summary.md): the tasks the
     board can draw, the lanes they name, card fields only. The full catalog
     (no `view`) is unchanged. */
  const summary = summaryRead
    ? boardSummary({
      now: Date.now(), files: projected.files, tasks: responseTasks, flows: projected.flows, pipelines: publicPipelines,
      revisionOf: id => laneRevisions.get(id),
      launchRoutes: launchProjection.routes, conversationAliases: registrySnapshot.conversationAliases,
      seat: readStore(boardSeatRefs), notices: [...noticeRows, ...seatDecisions], workLinks: fullWorkLinks,
    }) : null;
  if (summary) markTiming("files-board-summary");
  const launchRoutes = summary?.launchRoutes ?? launchProjection.routes;
  const data = {
    files: projected.files,
    ...(responsePinOverlayPaths.size ? { pinOverlayPaths: [...responsePinOverlayPaths] } : {}),
    projectCatalog: effectiveProjectCatalog,
    projectAliases: effectiveProjectAliases,
    projectDisplayNames,
    archivedProjects,
    ...(crownedProjects.length ? { crownedProjects } : {}),
    ...(Object.keys(projectCwds).length ? { projectCwds } : {}),
    flows: summary?.flows ?? projected.flows,
    pipelines: summary?.pipelines ?? publicPipelines,
    ...(summary ? { readProjection: "board-summary" as const, boardWindow: summary.boardWindow } : {}),
    workflows,
    /* A review's choice and comment belong to its project. This read has no
       project fence, so a caller that presents a capability gets the tasks
       without them; the route keeps that answer in a scope of its own. */
    tasks: summary?.tasks ?? responseTasks,
    ...(agentRead
      ? {}
      : { prototypeReviewNotices: noticeRows, ...(seatDecisions.length ? { seatDecisions: withNoticeTimers(seatDecisions) } : {}) }),
    ...(dependencies.secretRequestNotices?.length ? { secretRequestNotices: dependencies.secretRequestNotices } : {}),
    /* #2059: map lookups against the forge cache only; the sweep, not this
       request, talks to GitHub. */
    workLinks: summary?.workLinks ?? fullWorkLinks,
    systemHealth: {
      registry: registryHealth,
      storage: { incidents: storageIncidents, writes: readStore(() => stateWriteHealth(stateDir())) },
    },
    conversationAliases: registrySnapshot.conversationAliases,
    ...(Object.keys(launchRoutes).length ? { launchRoutes } : {}),
    ...(pipelinesError ? { pipelinesError } : {}),
  } satisfies FilesResponse;
  const encoding = performance.now();
  const encoded = dependencies.encode?.(data);
  const body = encoded?.body ?? JSON.stringify(data);
  const etag = encoded?.etag ?? `"${createHash("sha1").update(body).digest("hex")}"`;
  markTiming("files-json");
  if (dependencies.buildTiming) {
    dependencies.buildTiming.storesMs = storesMs.toFixed(1);
    dependencies.buildTiming.assembleMs = Math.max(0, encoding - started - storesMs).toFixed(1);
    dependencies.buildTiming.jsonMs = (timingMark - encoding).toFixed(1);
  }
  const responseHeaders = { ETag: etag, "server-timing": timings.join(", ") };
  if (request.headers.get("if-none-match") === etag) {
    return new NextResponse(null, { status: 304, headers: responseHeaders });
  }
  return new NextResponse(body, {
    status: 200,
    headers: { "content-type": "application/json", ...responseHeaders },
  });
}
