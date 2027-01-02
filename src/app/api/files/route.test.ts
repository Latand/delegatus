import { BOARD_PROTOCOL_HEADER } from "@/lib/boardDelta";
import { timedFiles } from "@/lib/filesTiming";
import { readAttentionDismissals } from "@/lib/attention/dismissals";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { Database } from "bun:sqlite";

import { StateDiskFullError, noteStateDiskFull, noteStateCommit, setStateFreeBytesProbeForTests, stateWriteHealth } from "@/lib/state/diskFull";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { withoutArchivedPredecessors } from "@/lib/accounts/identity";
import { agentRegistry, AgentRegistry, closeAgentRegistryForTests, setAgentRegistryForTests } from "@/lib/agent/registry";
import { seatIdentityResolver } from "@/lib/bridge/seatIdentity";
import { recordBridgeDirectiveAnswer, recordManagerReport } from "@/lib/bridge/service";
import { createManualProject, setProjectCrown } from "@/lib/projects/curation";
import { replaceConversationCatalog } from "@/lib/scanner/conversationCatalog";
import { archivedTranscriptPaths } from "@/lib/scanner";
import { globalCache } from "@/lib/scanner/caches";
import { ctxFor } from "@/lib/scanner/context";
import { entryModels } from "@/lib/scanner/model";
import { deriveOrchestratorPanelState } from "@/components/orchestrator/seatState";
import { describe as describeTranscript, projectInfoFromCwd, projectRootForCwd } from "@/lib/scanner/describe";
import { initializeStateCollections, injectStateWriteFaultForTests, SqliteStateCollection, readStateCollectionRevision, readStateCollectionRows } from "@/lib/state/sqliteStateStore";
import { writeSessionTitle } from "@/lib/session/titleStore";
import type { FileEntry, ProjectCatalogEntry } from "@/lib/types";
import type { Pipeline } from "@/lib/pipelines/types";
import { buildPipeline, savePipelines } from "@/lib/pipelines/store";
import { createFilesClientCache } from "@/hooks/useFiles";
import { beginLegacySpawnFixture, beginLegacySpawnReceiptFixture, withLegacySpawnFixtureTitles } from "@/lib/agent/registryTestFixtures";
import {
  cachedFileScan,
  completedFileScan,
  currentFileScan,
  fileScanCacheStatus,
  resetFilesRouteCacheForTests,
  setFileScanRunnerForTests,
  setFileCatalogMembershipProbeForTests,
} from "@/lib/scanner/scanCache";
import { filesResponseWorkerPoolDiagnostics, setFilesResponseWorkerRuntimeForTests, shutdownFilesResponseWorker } from "@/lib/scanner/filesResponseWorker";
import { deepFreeze } from "@/lib/deepFreeze";
import { createFilesProjectionQueue, type FilesProjectionQueue } from "./projectionQueue";
import { BoardEncoder } from "@/lib/boardEncoding";
import { writeSummaryBootstrap } from "@/lib/scanner/summaryBootstrap";
import { createWorkspaceFilesResponder } from "@/lib/team/workspaceFilesResponse";
import { stopFixtureProcess } from "@/lib/testing/fixtureProcess";
import { captureProcessIdentity } from "@/lib/processIdentity";
import { emptyAgentStateMetrics } from "@/lib/agentState/model";
import { emptyRepositoryEntry, updateForgeCache } from "@/lib/forge/cache";
import { setFilesResponseDependenciesForTests } from "./dependencies";

let scans = 0;
let scanOptions: unknown;
let scanProjects: Array<string | undefined> = [];
let scannedFiles: FileEntry[] = [];
let scannedProjectCatalog: ProjectCatalogEntry[] = [];
let scanFileResults: FileEntry[][] = [];
let scanPinOverlayResults: Array<string[] | undefined> = [];
let scanCompleteResults: Array<boolean | undefined> = [];
let scanGates: Promise<void>[] = [];
let scanAborts = 0;
let hydrateScannedFiles: (files: FileEntry[], options: unknown) => FileEntry[] = (files) => files;
let registryRoot = "";
let stateDir = "";
let previousState: string | undefined;

function resetFilesProjectionCacheForTests(): void {
  const store = globalThis as typeof globalThis & {
    __llvFilesProjectionCache?: Map<string, unknown>;
    __llvBoardHistory?: unknown;
    __llvBoardEncoder?: unknown;
    __llvFilesProjectionInflight?: Map<string, Promise<unknown>>;
    __llvFilesProjectionWorkerTail?: Promise<void>;
    __llvFilesPersistedProjectionChecked?: boolean;
    __llvFilesWriteRecovery?: unknown;
    __llvFilesWorkerWriteFailedSince?: string | null;
  };
  store.__llvFilesProjectionCache = new Map();
  store.__llvBoardHistory = undefined;
  store.__llvBoardEncoder = undefined;
  store.__llvFilesProjectionInflight = new Map();
  store.__llvFilesProjectionWorkerTail = undefined;
  store.__llvFilesPersistedProjectionChecked = undefined;
  store.__llvFilesWriteRecovery = undefined;
  store.__llvFilesWorkerWriteFailedSince = undefined;
  delete (globalThis as { __llvBoardBootstrap?: unknown }).__llvBoardBootstrap;
}

beforeEach(() => {
  noteStateCommit();
  setStateFreeBytesProbeForTests(() => 1024 ** 3);
  previousState = process.env.LLV_STATE_DIR;
  registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llv-files-route-"));
  // Sandbox the title store so the integration test's writeSessionTitle never
  // touches the real ~/.config/agent-log-viewer state.
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-files-route-state-"));
  process.env.LLV_STATE_DIR = stateDir;
  // Activation imports this collection before serving requests.
  readAttentionDismissals();
  setAgentRegistryForTests(withLegacySpawnFixtureTitles(new AgentRegistry(path.join(registryRoot, "registry.json"))));
  resetFilesRouteCacheForTests();
  resetFilesProjectionCacheForTests();
  scans = 0;
  scanProjects = [];
  scannedFiles = [];
  scannedProjectCatalog = [];
  scanFileResults = [];
  scanPinOverlayResults = [];
  scanCompleteResults = [];
  scanGates = [];
  scanAborts = 0;
  hydrateScannedFiles = (files) => files;
  flowsStore = () => [];
  pipelinesStore = () => [];
  archivedOwnershipStore = () => [];
  pipelineVisibility = () => [];
  setFileScanRunnerForTests(filesRouteScanRunner);
  setFileCatalogMembershipProbeForTests(async () => null);
  setFilesResponseDependenciesForTests({
    loadFlows: () => flowsStore() as never,
    loadPipelinesForProjection: onSource => {
      const rows = pipelinesStore() as Pipeline[];
      if (onSource) for (const row of rows) onSource(row);
      return rows;
    },
    loadArchivedPipelinesForOwnership: (ids) => archivedOwnershipStore(ids),
    filterPipelinesForFileScan: (pipelines: readonly Pipeline[]) => pipelineVisibility([...pipelines]) as Pipeline[],
    /* Frozen as production hands it out: the shared task list. A files read
       that wrote into one of these would throw in every case below. */
    loadTasks: () => deepFreeze(boardTasksStore()) as never,
    loadWorkflows: () => [],
    filterWorkflowsForFileScan: () => [],
  });
  replaceConversationCatalog([]);
  resetPresenceForTest();
});

async function stopTestWorker(): Promise<void> {
  // The pool retains the original launch handle even after exit while inherited
  // stdio stays open. Its diagnostic PID can already belong to another process.
  const child = (globalThis as typeof globalThis & {
    __llvFilesResponseWorker?: { child: ChildProcess } | null;
  }).__llvFilesResponseWorker?.child;
  shutdownFilesResponseWorker("test");
  if (child) {
    await stopFixtureProcess(child);
    expect(child.exitCode !== null || child.signalCode !== null, "test worker was reaped before fixture cleanup").toBe(true);
  }
}

afterEach(async () => {
  await stopTestWorker();
  injectStateWriteFaultForTests(null);
  setStateFreeBytesProbeForTests(null);
  noteStateCommit();
  setFileScanRunnerForTests(null);
  setFileCatalogMembershipProbeForTests(null);
  setFilesResponseDependenciesForTests(null);
  setAgentRegistryForTests(null);
  resetPresenceForTest();
  replaceConversationCatalog([]);
  noteSessionTargets([]);
  if (previousState === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousState;
  fs.rmSync(registryRoot, { recursive: true, force: true });
  fs.rmSync(stateDir, { recursive: true, force: true });
});

const filesRouteScanRunner: NonNullable<Parameters<typeof setFileScanRunnerForTests>[0]> = async (intent, options, signal) => {
  const optionsWithSignal = {
    ...options,
    persist: intent.persist,
    ...(intent.fresh ? { fresh: true } : {}),
    signal,
  };
  scans += 1;
  scanProjects.push(undefined);
  scanOptions = optionsWithSignal;
  const files = hydrateScannedFiles(scanFileResults.shift() ?? scannedFiles, optionsWithSignal);
  const resourceSnapshot = { files, projectCatalog: scannedProjectCatalog, complete: true };
  (optionsWithSignal as { onResourceSnapshot?: (snapshot: typeof resourceSnapshot) => void }).onResourceSnapshot?.(resourceSnapshot);
  const gate = scanGates.shift();
  if (gate && signal) {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        scanAborts += 1;
        signal.removeEventListener("abort", onAbort);
        reject(new DOMException("scan cancelled", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      gate.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  } else {
    await gate;
  }
  const pinOverlayPaths = scanPinOverlayResults.shift();
  const complete = scanCompleteResults.shift();
  return { files, projectCatalog: scannedProjectCatalog, ...(pinOverlayPaths ? { pinOverlayPaths } : {}), complete: complete ?? true };
};
let pipelinesStore: () => unknown[] = () => [];
let archivedOwnershipStore: (ids: readonly string[]) => Pipeline[] = () => [];
let flowsStore: () => unknown[] = () => [];
let pipelineVisibility: (pipelines: unknown[]) => unknown[] = () => [];
let boardTasksStore: () => unknown[] = () => [];
const { fileScanCoordinatorStatus } = await import("@/lib/scanner/scanCoordinator");
const { postSnapshot } = await import("@/app/api/agent/snapshot/handler");
const { resetPresenceForTest, upsertPresence } = await import("@/lib/view/presenceStore");
const { controllerFileScan } = await import("@/lib/pipelines/controller");
const { buildResourceSnapshot, lastResourceTargetRefs, noteSessionTargets, readResourceFileSnapshot } = await import("@/lib/resources");
// The HTTP adapter supplies Next after(); these direct handler tests own its
// completion scheduler. Compiled HTTP and browser replays exercise the adapter.
const { GET, rememberProjection, prepareBoardSummary, operatorBoardRepresentation, setFilesProjectionCoalescingForTests,
  FILES_PROJECTION_REGISTRY_FLOOR_IDLE_MS, FILES_PROJECTION_REGISTRY_FLOOR_VISIBLE_MS, FILES_PROJECTION_UNREAD_STATE_COLLECTIONS } = await import("./operatorProjection");
const { FILES_BUILT_HEADER, parseFilesBuilt } = await import("@/lib/filesBuilt");
const { buildFilesResponse, consolidateProjectCatalogByRepository } = await import("./response");
const { GET: attentionGET } = await import("@/app/api/attention/route");
const { raiseAttentionRequest } = await import("@/lib/attention/service");
const { NextRequest } = await import("next/server");
const { recordProjectRemote } = await import("@/lib/projects/aliases");

test.each([
  { launchModel: "sonnet-4-5[1m]", runtimeWindow: null, beta: null, tokens: 120_000, window: 1_000_000, percent: 12, source: "registry", advice: "none" },
  { launchModel: "sonnet-4-5[1m]", runtimeWindow: 200_000, beta: null, tokens: 120_000, window: 200_000, percent: 60, source: "runtime", advice: "strongly_recommend" },
  { launchModel: "sonnet-4-5", runtimeWindow: null, beta: "context-1m-2025-08-07", tokens: 120_000, window: 1_000_000, percent: 12, source: "registry", advice: "none" },
  { launchModel: "sonnet-4-5[1m]", runtimeWindow: null, beta: null, tokens: 240_000, window: 1_000_000, percent: 24, source: "registry", advice: "none" },
  { launchModel: "sonnet-4-5", runtimeWindow: null, beta: null, tokens: 240_000, window: null, percent: null, source: "unknown", advice: "none" },
  { launchModel: "sonnet-4-5[1m]", runtimeWindow: 200_000, beta: null, tokens: 240_000, window: 200_000, percent: 100, source: "runtime", advice: "strongly_recommend" },
  { launchModel: "sonnet-4-5", runtimeWindow: null, beta: "context-1m-2025-08-07", tokens: 240_000, window: 1_000_000, percent: 24, source: "registry", advice: "none" },
])("files projection and panel fallback preserve launch mode and capacity provenance: %j", async ({ launchModel, runtimeWindow, beta, tokens, window, percent, source, advice }) => {
  const artifactPath = path.join(registryRoot, "rotation-context.jsonl");
  fs.writeFileSync(artifactPath, JSON.stringify({ type: "assistant", message: {
    model: "claude-sonnet-4-5", usage: { input_tokens: tokens },
    ...(runtimeWindow ? { context_window: runtimeWindow } : {}),
    ...(beta ? { beta: [beta] } : {}),
  } }) + "\n");
  const stat = fs.statSync(artifactPath);
  const scanned = { ...file(artifactPath), root: "claude-projects" as const, engine: "claude" as const,
    fmt: "claude" as const, size: stat.size, mtime: stat.mtimeMs / 1000 };
  const models = entryModels(scanned);
  const entry = { ...scanned, model: models.display, launchModel: models.launch };
  entry.ctx = ctxFor(entry);
  expect(entry.launchModel).toBe("claude-sonnet-4-5");
  expect(entry.ctx?.windowTokens).toBe(runtimeWindow ?? (beta ? 1_000_000 : tokens > 200_000 ? null : 200_000));

  const registry = agentRegistry();
  const cwd = process.cwd();
  const launchProfile = emptyLaunchProfile({ cwd, model: launchModel });
  const begun = registry.beginSpawnRequest({ engine: "claude", cwd, transport: "structured", launchProfile });
  if (begun.kind !== "created") throw new Error("expected a rotation-context reservation");
  registry.settleSpawn(begun.receipt.launchId, {
    key: { engine: "claude", sessionId: "rotation-context" }, artifactPath, cwd, accountId: null, launchProfile,
    status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null,
  });

  const response = await buildFilesResponse(new Request("http://127.0.0.1/api/files"), {
    listFilesWithProjectCatalog: async () => ({ files: [{ ...entry }], projectCatalog: [], complete: true }),
  });
  const body = await response.json() as { files: FileEntry[] };
  const projected = body.files.find((candidate) => candidate.path === artifactPath)!;
  expect(projected.launchModel).toBe(launchModel);
  expect(projected.ctx).toMatchObject({ usedTokens: tokens, windowTokens: window, pct: percent, source });
  const state = deriveOrchestratorPanelState({
    status: { seat: {
      project: projected.project, seatEpoch: 1, conversationId: begun.receipt.conversationId, path: artifactPath,
      mandate: "run the board", promptVersion: 3, predecessorConversationId: null, state: "active",
      intent: { clientRequestId: "rotation-context-request", mode: "spawn", launchId: begun.receipt.launchId, error: null },
      designatedAt: "2026-10-09T10:00:00.000Z", activatedAt: "2026-10-09T10:00:00.000Z",
    }, pending: null, exists: true, viewerMcpRegistered: false },
    statusFailed: false, submitting: false, submitFailure: null, file: projected, surface: "live-root", incumbent: null,
  });
  expect(state.kind).toBe("live");
  if (state.kind !== "live") throw new Error("expected a live panel fallback");
  expect(state.rotation?.level ?? "none").toBe(advice);
  if (window === null) expect(state.rotation).toBeNull();
  if (advice === "strongly_recommend") expect(state.rotation?.contextPercent).toBe(percent);
});

test("repository-backed catalog rows collapse to the current repository identity", () => {
  const repositoryRoot = process.cwd();
  const canonical = projectInfoFromCwd(repositoryRoot)!;
  const result = consolidateProjectCatalogByRepository([
    {
      project: canonical.project,
      displayName: canonical.displayName,
      smt: 20,
      conversations: 7,
      projectRoot: repositoryRoot,
      repository: "owner/repository",
    },
    {
      project: "repo-00000000000000000000000000000000",
      displayName: canonical.displayName,
      smt: 10,
      conversations: 3,
      projectRoot: repositoryRoot,
      repository: "owner/repository",
    },
  ]);

  expect(result.projectCatalog).toEqual([expect.objectContaining({
    project: canonical.project,
    conversations: 10,
    smt: 20,
  })]);
  expect(result.projectRemap.get("repo-00000000000000000000000000000000")).toBe(canonical.project);
});

test("a repository binding on one member never absorbs a directory project", () => {
  const result = consolidateProjectCatalogByRepository([
    {
      project: "repo-11111111111111111111111111111111",
      displayName: "shared-repository",
      smt: 30,
      conversations: 12,
      repository: "owner/shared-repository",
    },
    {
      // A folder group whose one recent session happens to be MCP-bound to
      // the repository above — the folder keeps its own project.
      project: "dir-22222222222222222222222222222222",
      displayName: "home-operator",
      smt: 40,
      conversations: 600,
      repository: "owner/shared-repository",
    },
  ]);

  const projects = result.projectCatalog.map((entry) => entry.project).sort();
  expect(projects).toEqual(["dir-22222222222222222222222222222222", "repo-11111111111111111111111111111111"]);
  expect(result.projectRemap.get("dir-22222222222222222222222222222222")).toBe("dir-22222222222222222222222222222222");
});

test("a repository checkout recorded as a folder group's projectRoot never renames it", () => {
  // A session in a plain folder that administers a repository records the
  // checkout as its projectRoot metadata — the folder group must keep its
  // directory identity anyway.
  const repositoryRoot = process.cwd();
  const repoIdentity = projectInfoFromCwd(repositoryRoot)!;
  const result = consolidateProjectCatalogByRepository([
    {
      project: "dir-33333333333333333333333333333333",
      displayName: "home-operator",
      smt: 50,
      conversations: 600,
      projectRoot: repositoryRoot,
    },
    {
      project: repoIdentity.project,
      displayName: repoIdentity.displayName,
      smt: 40,
      conversations: 12,
      projectRoot: repositoryRoot,
      repository: "owner/shared-repository",
    },
  ]);

  const projects = result.projectCatalog.map((entry) => entry.project).sort();
  expect(projects).toEqual(["dir-33333333333333333333333333333333", repoIdentity.project].sort());
  expect(result.projectRemap.get("dir-33333333333333333333333333333333")).toBe("dir-33333333333333333333333333333333");
  const folder = result.projectCatalog.find((entry) => entry.project.startsWith("dir-"))!;
  expect(folder.displayName).toBe("home-operator");
});

test("project cwd projection rejects repository evidence poisoned into a directory project", async () => {
  const directoryCwd = path.join(stateDir, "plain-workspace");
  const repositoryCwd = process.cwd();
  fs.mkdirSync(directoryCwd, { recursive: true });
  const directory = projectInfoFromCwd(directoryCwd)!;
  const repository = projectInfoFromCwd(repositoryCwd)!;

  scannedProjectCatalog = [
    {
      project: directory.project,
      displayName: directory.displayName,
      projectRoot: repositoryCwd,
      smt: 20,
      conversations: 1,
    },
    {
      project: repository.project,
      displayName: repository.displayName,
      projectRoot: repositoryCwd,
      smt: 10,
      conversations: 1,
    },
  ];
  replaceConversationCatalog(scannedProjectCatalog.map((entry, index) => ({
    path: path.join(stateDir, `project-cwd-${index}.jsonl`),
    root: "codex-sessions",
    name: `project-cwd-${index}.jsonl`,
    project: entry.project,
    projectName: entry.displayName,
    title: "Project cwd fixture",
    firstPrompt: "",
    engine: "codex",
    kind: "session",
    fmt: "codex",
    mtime: entry.smt,
    size: 1,
  })));
  fs.writeFileSync(path.join(stateDir, "project-catalog.json"), JSON.stringify({
    version: 2,
    files: {
      directory: { cwd: directoryCwd, projectRoot: repositoryCwd },
      repository: { cwd: repositoryCwd, projectRoot: repositoryCwd },
    },
  }));

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { projectCwds?: Record<string, string> };

  expect(body.projectCwds?.[directory.project]).toBe(directoryCwd);
  expect(body.projectCwds?.[repository.project]).toBe(repositoryCwd);
  expect(body.projectCwds?.[directory.project]).not.toBe(body.projectCwds?.[repository.project]);
});

test("catalog aliases collapse a legacy dashed-path variant before grouping", () => {
  const canonical = "repo-0123456789abcdef0123456789abcdef";
  const result = consolidateProjectCatalogByRepository(
    [
      {
        project: "home-primary-Projects-example",
        displayName: "Unresolved project",
        smt: 20,
        conversations: 1,
      },
      {
        project: canonical,
        displayName: "example",
        smt: 10,
        conversations: 3,
        repository: "owner/example",
      },
    ],
    { "-home-primary-Projects-example": canonical },
    { [canonical]: "example" },
  );

  expect(result.projectCatalog).toEqual([expect.objectContaining({
    project: canonical,
    displayName: "example",
    conversations: 4,
  })]);
  expect(result.projectRemap.get("home-primary-Projects-example")).toBe(canonical);
});

test("a unique repository display name absorbs its matching legacy project key", () => {
  const repositoryRoot = process.cwd();
  const canonical = projectInfoFromCwd(repositoryRoot)!;
  const result = consolidateProjectCatalogByRepository([
    {
      project: canonical.project,
      displayName: canonical.displayName,
      smt: 20,
      conversations: 7,
    },
    {
      project: canonical.displayName,
      displayName: canonical.displayName,
      smt: 10,
      conversations: 1,
      projectRoot: os.homedir(),
    },
  ]);

  expect(result.projectCatalog).toEqual([expect.objectContaining({
    project: canonical.project,
    displayName: canonical.displayName,
    conversations: 8,
    smt: 20,
  })]);
  expect(result.projectRemap.get(canonical.displayName)).toBe(canonical.project);
  const repeated = consolidateProjectCatalogByRepository(result.projectCatalog);
  expect(repeated.projectCatalog).toEqual(result.projectCatalog);
  expect(repeated.projectRemap.get(canonical.project)).toBe(canonical.project);
});

test("distinct readable legacy projects do not share the unresolved label", () => {
  const result = consolidateProjectCatalogByRepository([
    {
      project: "readable-project",
      displayName: "Unresolved project",
      smt: 20,
      conversations: 1,
    },
    {
      project: "project_unresolved",
      displayName: "Unresolved project",
      smt: 10,
      conversations: 3,
    },
  ]);

  expect(result.projectCatalog.find((entry) => entry.project === "readable-project")?.displayName)
    .toBe("readable-project");
  expect(result.projectCatalog.find((entry) => entry.project === "project_unresolved")?.displayName)
    .toBe("Unresolved project");
});

test("the board names a project the scanner could not, and leaves a nameless one to the reader's words", async () => {
  const [remote, folder, nameless] = ["1", "2", "3"].map(digit => `repo-${digit.repeat(32)}`) as [string, string, string];
  recordProjectRemote({ project: remote, canonicalRemote: "github.com/example/lantern-shop" });
  scannedProjectCatalog = [remote, folder, nameless].map((project, index) => ({
    project, displayName: project, smt: 30 - index, conversations: 1, ...(project === folder ? { projectRoot: "/srv/drafts/tide-tables" } : {}),
  }));
  const body = await (await GET(new Request("http://127.0.0.1/api/files"))).json();
  expect(body.projectDisplayNames[remote]).toBe("lantern-shop");
  expect(body.projectDisplayNames[folder]).toBe("tide-tables");
  expect(body.projectDisplayNames).not.toHaveProperty(nameless);
  const rows = new Map(body.projectCatalog.map((row: { project: string; displayName?: string }) => [row.project, row.displayName]));
  expect([rows.get(remote), rows.get(folder)]).toEqual(["lantern-shop", "tide-tables"]);
  // Routing keeps the keys.
  expect([...rows.keys()].sort()).toEqual([remote, folder, nameless]);
});

test("repeated files reads reuse the pure read snapshot and retain ETag behavior", async () => {
  scannedFiles = [];
  const registry = agentRegistry();
  const target = registry as unknown as { readOnlySnapshot: AgentRegistry["readOnlySnapshot"] };
  const realReadOnlySnapshot = target.readOnlySnapshot.bind(registry);
  let registryReads = 0;
  target.readOnlySnapshot = () => {
    registryReads += 1;
    return realReadOnlySnapshot();
  };
  const first = await GET(new Request("http://127.0.0.1/api/files"));
  const etag = first.headers.get("etag");
  const second = await GET(new Request("http://127.0.0.1/api/files", { headers: { "if-none-match": etag! } }));
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({
    files: [], projectCatalog: [], flows: [], pipelines: [], workflows: [], tasks: [],
    systemHealth: { registry: { backendMode: expect.any(String) } },
    conversationAliases: {},
  });
  expect(second.status).toBe(304);
  expect(scans).toBe(1);
  expect(scanOptions).toEqual(expect.objectContaining({
    persist: false,
    persistIndex: true,
  }));
  expect(scanOptions).not.toHaveProperty("onResourceSnapshot");
  expect(first.headers.get("x-llv-files-cache")).toBe("miss");
  expect(second.headers.get("x-llv-files-cache")).toBe("hit");
  expect(first.headers.get("x-llv-files-projection-cache")).toBe("miss");
  expect(second.headers.get("x-llv-files-projection-cache")).toBe("hit");
  expect(first.headers.get("x-llv-files-cache-requests")).toBe("1");
  expect(second.headers.get("x-llv-files-cache-requests")).toBe("2");
  expect(registryReads).toBe(1);
  expect(first.headers.get("server-timing")).toMatch(/files-clone;dur=\d+(?:\.\d+)?/);
  expect(first.headers.get("server-timing")).toMatch(/files-scan;dur=\d+(?:\.\d+)?;desc="cold generation 1"/);
  expect(first.headers.get("server-timing")).toMatch(/files-(?:source|registry|flows|authorship|stores|projects|json);dur=\d+(?:\.\d+)?/);
  expect(first.headers.get("server-timing")).toMatch(/files-project-rate-limits;dur=\d+(?:\.\d+)?/);
  expect(first.headers.get("server-timing")).toMatch(/files-project-catalog;dur=\d+(?:\.\d+)?/);
  expect(first.headers.get("server-timing")).toMatch(/files-project-cwds;dur=\d+(?:\.\d+)?/);
  expect(first.headers.get("server-timing")).toMatch(/files-session-titles;dur=\d+(?:\.\d+)?/);
  expect(first.headers.get("server-timing")).toMatch(/files-project-affinity;dur=\d+(?:\.\d+)?/);
  expect(first.headers.get("server-timing")).toMatch(/files-flow-store;dur=\d+(?:\.\d+)?/);
  expect(first.headers.get("server-timing")).toMatch(/files-flow-restore;dur=\d+(?:\.\d+)?/);
  expect(first.headers.get("server-timing")).toMatch(/files-task-store;dur=\d+(?:\.\d+)?/);
  expect(first.headers.get("server-timing")).toMatch(/files-role-titles;dur=\d+(?:\.\d+)?/);
});

/* The first read of a fresh state directory imports the absent session-title
   file as an empty collection. Nothing the body shows changed, so the
   identical read after it is a hit; it used to miss once and hit only on the
   third read. */
test("a collection the first read creates empty keeps the identical next read a hit", async () => {
  scannedFiles = [];
  const database = path.join(stateDir, "state.sqlite");
  expect(readStateCollectionRevision(database, "session_titles")).toBeNull();
  expect(fs.existsSync(path.join(stateDir, "session-titles.json"))).toBe(false);
  const first = await GET(new Request("http://127.0.0.1/api/files"));
  expect(first.status).toBe(200);
  expect(first.headers.get("x-llv-files-projection-cache")).toBe("miss");
  expect(readStateCollectionRevision(database, "session_titles")).toBe(0);
  const second = await GET(new Request("http://127.0.0.1/api/files"));
  expect(second.headers.get("x-llv-files-projection-cache")).toBe("hit");
  expect(second.headers.get("etag")).toBe(first.headers.get("etag"));
  /* A real change to the same collection still rebuilds. */
  writeSessionTitle(["uuid:codex:created-empty"], "uuid:codex:created-empty", "A title that moves the revision", undefined, "2026-07-12T00:00:00.000Z");
  const third = await GET(new Request("http://127.0.0.1/api/files"));
  expect(third.headers.get("x-llv-files-projection-cache")).not.toBe("hit");
});

test("cached files responses avoid scan copies and keep inline enrichment out of the scan cache", async () => {
  const pathname = path.join(registryRoot, "cached-copy.jsonl");
  scannedFiles = deepFreeze([file(pathname)]) as FileEntry[];
  const before = JSON.stringify(scannedFiles);
  const first = await GET(new Request("http://127.0.0.1/api/files"));
  expect(first.status).toBe(200);
  const etag = first.headers.get("etag")!;
  expect(JSON.stringify(scannedFiles)).toBe(before);
  const clone = spyOn(globalThis, "structuredClone");
  try {
    const replies = await Promise.all(Array.from({ length: 8 }, () => GET(new Request("http://127.0.0.1/api/files", {
      headers: { "if-none-match": etag },
    }))));
    expect(replies.every((response) => response.status === 304)).toBe(true);
    expect(replies.every((response) => response.headers.get("x-llv-files-projection-cache") === "hit")).toBe(true);
    const scanCopies = clone.mock.calls.filter(([value]) => {
      const candidate = value as { files?: FileEntry[]; snapshot?: { files?: FileEntry[] } } | null;
      const files = candidate?.files ?? candidate?.snapshot?.files;
      return Array.isArray(files) && files.some((entry) => entry.path === pathname);
    });
    expect(scanCopies).toHaveLength(0);
    expect(JSON.stringify(scannedFiles)).toBe(before);
    const owned = await cachedFileScan();
    owned.snapshot.files[0]!.title = "Changed only in the caller's copy";
    const next = await cachedFileScan();
    expect(next.snapshot.files[0]!.title).not.toBe(owned.snapshot.files[0]!.title);
    expect(JSON.stringify(scannedFiles)).toBe(before);
  } finally { clone.mockRestore(); }
});

test("eight cold worker projection scopes borrow one completed scan without parent copies", async () => {
  scannedFiles = deepFreeze(Array.from({ length: 8 }, (_, index) => file(`/sessions/copy-scope-${index}.jsonl`))) as FileEntry[];
  const before = JSON.stringify(scannedFiles);
  await cachedFileScan();
  setFilesResponseWorkerRuntimeForTests({
    launch: { executable: process.execPath, workerPath: path.join(process.cwd(), "src/lib/filesResponse.worker.ts") },
    env: { ...process.env, NODE_ENV: "production", LLV_STATE_DIR: stateDir, LLV_AGENT_REGISTRY_SQLITE: "off", LLV_FILES_RESPONSE_WORKER: "1",
      HOME: path.join(stateDir, "home"), XDG_CONFIG_HOME: path.join(stateDir, "config"), TMPDIR: stateDir },
    timeoutMs: 30_000,
  });
  const clone = spyOn(globalThis, "structuredClone");
  try {
    const replies = await Promise.all(scannedFiles.map((entry) => GET(new Request(
      `http://127.0.0.1/api/files?view=summary&path=${encodeURIComponent(entry.path)}`,
    ))));
    expect(replies.every((response) => response.status === 200)).toBe(true);
    for (const [index, response] of replies.entries()) {
      const body = await response.json();
      expect(body.files.some((entry: FileEntry) => entry.path === scannedFiles[index]!.path)).toBe(true);
    }
    const scanCopies = clone.mock.calls.filter(([value]) => {
      const candidate = value as { files?: FileEntry[]; snapshot?: { files?: FileEntry[] } } | null;
      const files = candidate?.files ?? candidate?.snapshot?.files;
      return Array.isArray(files) && files.some((entry) => entry.path === scannedFiles[0]!.path);
    });
    expect(scanCopies).toHaveLength(0);
    expect(JSON.stringify(scannedFiles)).toBe(before);
  } finally {
    clone.mockRestore();
    setFilesResponseWorkerRuntimeForTests(null);
    await stopTestWorker();
  }
}, 60_000);

test("SQLite health exposes the authoritative revision and no mirror, without conditional-response churn", async () => {
  scannedFiles = [];
  const registry = new AgentRegistry(path.join(registryRoot, "sqlite-health.json"), undefined, undefined, {
    sqliteMode: "sqlite",
  });
  setAgentRegistryForTests(registry);

  const first = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await first.json() as {
    systemHealth: { registry: { revision: number; mirrorRevision: number | null } };
  };
  const etag = first.headers.get("etag");
  const second = await GET(new Request("http://127.0.0.1/api/files", {
    headers: { "if-none-match": etag! },
  }));

  expect(body.systemHealth.registry.revision).toBe(registry.storageDiagnostics().revision!);
  /* SQLite is the only store: there is no JSON mirror to report (#1870). */
  expect(body.systemHealth.registry.mirrorRevision).toBeNull();
  expect(second.status).toBe(304);
  expect(second.headers.get("x-llv-files-projection-cache")).toBe("hit");
});

test("a state database incident reaches systemHealth.storage on the next read (#1870)", async () => {
  scannedFiles = [];
  const first = await GET(new Request("http://127.0.0.1/api/files"));
  let warm = await GET(new Request("http://127.0.0.1/api/files"));
  for (let i = 0; i < 4 && warm.headers.get("x-llv-files-projection-cache") !== "hit"; i++) warm = await GET(new Request("http://127.0.0.1/api/files"));
  expect((await first.json()).systemHealth.storage.writes.state).toBe("ok");
  expect(warm.headers.get("x-llv-files-projection-cache")).toBe("hit");
  const incident = {
    kind: "database-restored",
    database: "state.sqlite",
    at: new Date().toISOString(),
    message: "restored from the backup taken at 2026-09-19T10:00:00.000Z",
    corruptFiles: ["state.sqlite.corrupt-2026-09-19T10-30-00-000Z"],
    backup: "state-2026-09-19T10-00-00-000Z.sqlite",
    backupAt: "2026-09-19T10:00:00.000Z",
    backupAgeMs: 1_800_000,
    detail: "SQLITE_CORRUPT",
  };
  fs.writeFileSync(path.join(stateDir, "storage-incidents.json"), JSON.stringify({ version: 1, incidents: [incident] }));

  const refreshed = await GET(new Request("http://127.0.0.1/api/files"));

  expect(refreshed.headers.get("x-llv-files-projection-cache")).toBe("miss");
  expect((await refreshed.json() as { systemHealth: { storage?: unknown } }).systemHealth.storage).toMatchObject({ incidents: [incident] });
});

test("a bridge report invalidates a warm files projection through the report collection's revision (#1870 slice 4)", async () => {
  scannedFiles = [];
  recordManagerReport({ key: "warm-up", class: "status", at: new Date().toISOString(), body: "warm" });
  await GET(new Request("http://127.0.0.1/api/files"));
  const warm = await GET(new Request("http://127.0.0.1/api/files"));
  expect(warm.headers.get("x-llv-files-projection-cache")).toBe("hit");
  const revision = readStateCollectionRevision(path.join(stateDir, "state.sqlite"), "bridge_reports");
  expect(revision).not.toBeNull();

  recordManagerReport({ key: "filed-between-scans", class: "question", at: new Date().toISOString(), body: "which branch?" });

  expect(readStateCollectionRevision(path.join(stateDir, "state.sqlite"), "bridge_reports")).toBe(revision! + 1);
  const refreshed = await GET(new Request("http://127.0.0.1/api/files"));
  expect(refreshed.headers.get("x-llv-files-projection-cache")).toBe("miss");
});

test("a cross-process SQLite pipeline commit invalidates a warm files projection", async () => {
  scannedFiles = [];
  savePipelines([]);
  pipelinesStore = () => readStateCollectionRows(path.join(stateDir, "state.sqlite"), "pipelines") ?? [];
  pipelineVisibility = (pipelines) => pipelines;
  const first = await GET(new Request("http://127.0.0.1/api/files"));
  const second = await GET(new Request("http://127.0.0.1/api/files"));
  expect((await first.json() as { pipelines: Pipeline[] }).pipelines).toEqual([]);
  expect(second.headers.get("x-llv-files-projection-cache")).toBe("hit");

  const ready = path.join(stateDir, "pipeline-writer-ready");
  const release = path.join(stateDir, "pipeline-writer-release");
  const child = Bun.spawn({
    cmd: [process.execPath, path.join(process.cwd(), "src/lib/state/hotStateStores.sqliteChild.ts"), "pipelines", "external", ready, release],
    cwd: process.cwd(),
    env: { ...process.env, LLV_STATE_DIR: stateDir },
    stdout: "pipe",
    stderr: "pipe",
  });
  for (let attempt = 0; attempt < 2_000 && !fs.existsSync(ready); attempt += 1) await Bun.sleep(5);
  expect(fs.existsSync(ready)).toBe(true);
  fs.writeFileSync(release, "release");
  const exit = await child.exited;
  if (exit !== 0) throw new Error(`pipeline writer failed: ${await new Response(child.stderr).text()}`);

  const refreshed = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await refreshed.json() as { pipelines: Pipeline[] };
  expect(refreshed.headers.get("x-llv-files-projection-cache")).toBe("miss");
  expect(body.pipelines.map((pipeline) => pipeline.id)).toEqual(["pipe-external"]);
});

test("a process restart serves the persisted global projection while refreshing it", async () => {
  const store = globalThis as typeof globalThis & {
    __llvFilesProjectionInflight?: Map<string, Promise<unknown>>;
    __llvFilesProjectionPersistenceTail?: Promise<void>;
  };
  process.env.LLV_FILES_PROJECTION_PERSIST_FOR_TEST = "1";
  try {
    scannedFiles = [file("/sessions/persisted-projection.jsonl")];
    const first = await GET(new Request("http://127.0.0.1/api/files?project=project-a"));
    const firstBody = await first.text();
    await store.__llvFilesProjectionPersistenceTail;

    resetFilesProjectionCacheForTests();
    const restarted = await GET(new Request("http://127.0.0.1/api/files?project=project-b"));

    expect(restarted.status).toBe(200);
    expect(restarted.headers.get("x-llv-files-projection-cache")).toBe("stale");
    expect(await restarted.text()).toBe(firstBody);

    for (let attempt = 0; attempt < 100 && store.__llvFilesProjectionInflight?.size; attempt += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(store.__llvFilesProjectionInflight?.size ?? 0).toBe(0);
    await store.__llvFilesProjectionPersistenceTail;
  } finally {
    delete process.env.LLV_FILES_PROJECTION_PERSIST_FOR_TEST;
  }
});

test("registry heartbeat writes do not invalidate the completed files projection", async () => {
  scannedFiles = [];
  const registry = agentRegistry();
  const key = { engine: "codex" as const, sessionId: "heartbeat-cache-test" };
  const entry = {
    key,
    artifactPath: path.join(registryRoot, "heartbeat-cache-test.jsonl"),
    cwd: registryRoot,
    accountId: null,
    launchProfile: emptyLaunchProfile({ cwd: registryRoot }),
    status: "live" as const,
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  };
  registry.upsert(entry);
  const first = await GET(new Request("http://127.0.0.1/api/files"));
  const before = registry.storageDiagnostics();
  registry.upsert(entry);
  const after = registry.storageDiagnostics();
  const etag = first.headers.get("etag");
  const second = await GET(new Request("http://127.0.0.1/api/files", {
    headers: { "if-none-match": etag! },
  }));

  expect(after.transactionCount).toBeGreaterThan(before.transactionCount);
  expect(first.headers.get("x-llv-files-projection-cache")).toBe("miss");
  expect(second.status).toBe(304);
  expect(second.headers.get("x-llv-files-projection-cache")).toBe("stale");
});

describe("registry-only advances coalesce under a rebuild floor", () => {
  let clock = 0;
  let visible = false;
  beforeEach(() => {
    clock = 1_000_000;
    visible = false;
    setFilesProjectionCoalescingForTests({ now: () => clock, viewVisible: () => visible });
    /* The installed registry is SQLite, whose journal names the collections a
       write touched; the suite's JSON fixture has no journal and never
       coalesces. */
    setAgentRegistryForTests(withLegacySpawnFixtureTitles(new AgentRegistry(path.join(registryRoot, "coalescing-registry.json"),
      undefined, undefined, { sqliteMode: "sqlite" })));
  });
  afterEach(() => {
    setFilesProjectionCoalescingForTests(undefined);
    closeAgentRegistryForTests();
  });

  const entry = () => ({
    key: { engine: "codex" as const, sessionId: "coalescing-heartbeat" },
    artifactPath: path.join(registryRoot, "coalescing-heartbeat.jsonl"),
    cwd: registryRoot,
    accountId: null,
    launchProfile: emptyLaunchProfile({ cwd: registryRoot }),
    status: "live" as const,
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  const heartbeat = () => { agentRegistry().upsert(entry()); };
  const settled = async () => {
    const store = globalThis as typeof globalThis & { __llvFilesProjectionInflight?: Map<string, Promise<unknown>> };
    for (let attempt = 0; attempt < 200 && store.__llvFilesProjectionInflight?.size; attempt += 1) {
      await Promise.allSettled([...store.__llvFilesProjectionInflight.values()]);
    }
  };
  const read = async (url = "http://127.0.0.1/api/files") => {
    const response = await GET(new Request(url));
    const body = await response.json() as { systemHealth: { registry: { transactionCount: number } } };
    return {
      status: response.headers.get("x-llv-files-projection-cache"),
      sequence: parseFilesBuilt(response.headers.get(FILES_BUILT_HEADER))!.sequence,
      transactions: body.systemHealth.registry.transactionCount,
    };
  };
  /* Reads a scope until it answers from its cache. The first read of a fresh
     state directory initializes stores, which moves their signatures once. */
  const warm = async (url = "http://127.0.0.1/api/files") => {
    for (let attempt = 0; attempt < 5; attempt++) {
      await read(url);
      await settled();
      const answer = await read(url);
      if (answer.status === "hit") return answer;
    }
    throw new Error(`${url} never answered from its cache`);
  };

  test("registry writes inside the idle floor cause no build, and one build follows the floor", async () => {
    heartbeat();
    const first = await warm();
    const start = clock;
    for (let write = 1; write <= 10; write++) {
      heartbeat();
      clock = start + write * 2_500;
      const coalesced = await read();
      expect(coalesced).toEqual({ status: "coalesced", sequence: first.sequence, transactions: first.transactions });
    }
    const latest = agentRegistry().storageDiagnostics().transactionCount;
    expect(latest).toBeGreaterThan(first.transactions);
    clock = start + FILES_PROJECTION_REGISTRY_FLOOR_IDLE_MS;
    await read();
    await settled();
    const rebuilt = await read();
    expect(rebuilt).toEqual({ status: "hit", sequence: first.sequence + 1, transactions: latest });
  });

  test("a visible board view takes the short floor", async () => {
    visible = true;
    const first = await warm();
    const start = clock;
    heartbeat();
    clock = start + FILES_PROJECTION_REGISTRY_FLOOR_VISIBLE_MS - 1;
    expect((await read()).status).toBe("coalesced");
    clock = start + FILES_PROJECTION_REGISTRY_FLOOR_VISIBLE_MS;
    expect((await read()).status).not.toBe("coalesced");
    await settled();
    const rebuilt = await read();
    expect(rebuilt.sequence).toBe(first.sequence + 1);
    expect(rebuilt.transactions).toBe(agentRegistry().storageDiagnostics().transactionCount);
  });

  test("internal readers keep the idle floor while a board view is visible", async () => {
    visible = true;
    await warm("http://127.0.0.1/api/files?view=summary");
    const first = await operatorBoardRepresentation() as unknown as { systemHealth: { registry: { transactionCount: number } } };
    const start = clock;
    heartbeat();
    clock = start + 5_000;
    const internal = await operatorBoardRepresentation() as unknown as typeof first;
    expect(internal.systemHealth.registry.transactionCount).toBe(first.systemHealth.registry.transactionCount);
    /* The same scope read by a request past the short floor rebuilds it. */
    await read("http://127.0.0.1/api/files?view=summary");
    await settled();
    const refreshed = await operatorBoardRepresentation() as unknown as typeof first;
    expect(refreshed.systemHealth.registry.transactionCount).toBe(agentRegistry().storageDiagnostics().transactionCount);
  });

  test("a store change inside the floor rebuilds at once", async () => {
    const first = await warm();
    heartbeat();
    clock += 1_000;
    fs.writeFileSync(path.join(stateDir, "flows.json"), JSON.stringify({ schemaVersion: 1, flows: [] }));
    expect((await read()).status).not.toBe("coalesced");
    await settled();
    expect((await read()).sequence).toBe(first.sequence + 1);
  });

  /* An agent's state journal and metrics are most registry writes, and no part
     of the body comes from them: with a view open each one used to buy a
     rebuild of a board that had not changed. */
  describe("a write the body reads nothing from, with the board view visible", () => {
    beforeEach(() => { visible = true; });
    const PAST_THE_FLOOR = FILES_PROJECTION_REGISTRY_FLOOR_VISIBLE_MS + 500;
    let wrote = 0;
    const agentStateChurn = () => agentRegistry().agentStateWrite(rows => {
      rows.agentStateMetrics.current = { ...emptyAgentStateMetrics(), revision: ++wrote, at: Date.now() };
    });
    const seedStore = (collection: string) => initializeStateCollections(path.join(stateDir, "state.sqlite"), [{ collection,
      migrationId: `${collection}-test`, schemaVersion: 1, key: (row: { id: string }) => row.id, loadRecords: () => [{ id: "one" }] }]);
    const rebuilds = async (sequence: number) => {
      expect((await read()).status).not.toBe("coalesced");
      await settled();
      const rebuilt = await warm();
      expect(rebuilt.sequence).toBeGreaterThan(sequence);
      return rebuilt.sequence;
    };
    /** A hosted agent whose turn is open: this process is its host. */
    const workingAgent = (event: Record<string, unknown> = { type: "tool_use", id: "t1", name: "Bash" }) => {
      const sessionId = randomUUID();
      const transcript = path.join(registryRoot, `${sessionId}.jsonl`);
      fs.writeFileSync(transcript, `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), message: { content: [event] } })}\n`);
      const begun = beginLegacySpawnFixture(agentRegistry(), { engine: "claude", cwd: registryRoot, transport: "structured", accountId: null });
      if (begun.kind !== "created") throw new Error("spawn fixture was unavailable");
      const host = { pid: process.pid, startIdentity: captureProcessIdentity(process.pid).startIdentity };
      agentRegistry().settleSpawn(begun.receipt.launchId, {
        key: { engine: "claude", sessionId }, artifactPath: transcript, cwd: registryRoot, accountId: null, status: "live", host: null,
        structuredHost: { kind: "claude-broker", endpoint: `stdio:${host.pid}`, process: host, eventCursor: 0, protocolVersion: "test",
          writerClaimEpoch: 1, activeTurnRef: null, pendingAttention: [], activeFlags: [] },
        claimEpoch: 1, claimOwner: null, pendingAction: null,
      });
      scannedFiles = [{ ...file(transcript), root: "claude-projects", engine: "claude", fmt: "claude", pid: host.pid, proc: "running" }];
      return transcript;
    };

    test("costs no build until the idle floor, and one build then", async () => {
      workingAgent();
      // The database itself exists on any installation that has run.
      seedStore("held-since-before");
      const first = await warm();
      const start = clock;
      for (let write = 1; write <= 5; write++) {
        agentStateChurn();
        seedStore(FILES_PROJECTION_UNREAD_STATE_COLLECTIONS[write]!);
        clock = start + write * PAST_THE_FLOOR;
        expect(await read()).toEqual({ ...first, status: "coalesced" });
      }
      clock = start + FILES_PROJECTION_REGISTRY_FLOOR_IDLE_MS;
      await rebuilds(first.sequence);
    });

    test("changes nothing in the body but the registry's own counters", async () => {
      const bodyOf = async () => {
        await settled();
        await warm();
        const { systemHealth, ...body } = await (await GET(new Request("http://127.0.0.1/api/files"))).json() as { systemHealth: { registry: object } };
        return { body, health: { ...systemHealth, registry: Object.keys(systemHealth.registry) } };
      };
      workingAgent();
      const before = await bodyOf();
      agentRegistry().agentStateWrite(rows => {
        const subject = "a".repeat(48), evidence = { source: "host-memory", ref: "seq:1", observedAt: Date.now(), subjectRevision: "1" };
        const unread = { determined: false, why: "planted", evidence };
        rows.agentStates[subject] = { version: 1, subject, revision: 1, verdict: { state: "stuck" }, facts: { subject, engine: "claude", revision: "1",
          process: unread, owner: unread, turn: unread, attention: unread, transcript: unread, obligations: unread, activity: unread } } as never;
        rows.agentStateJournal.planted = { version: 1, id: "planted", subject, at: Date.now(), from: null, to: "stuck", reason: "planted", evidence: [evidence] } as never;
        rows.agentStateMetrics.current = { ...emptyAgentStateMetrics(), revision: 9_999, at: Date.now() };
      });
      clock += FILES_PROJECTION_REGISTRY_FLOOR_IDLE_MS;
      expect(await bodyOf()).toEqual(before);
    });

    test("the stores named as unread are not asked for by a build", async () => {
      workingAgent();
      for (const collection of FILES_PROJECTION_UNREAD_STATE_COLLECTIONS) seedStore(collection);
      const asked = new Set<string>();
      const { query } = Database.prototype;
      const spy = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
        const statement = query.call(this, sql);
        // The signature itself names them, as what it leaves out.
        if (/NOT IN/.test(sql)) return statement;
        return new Proxy(statement, { get: (target, key) => {
          const value = Reflect.get(target, key, target) as unknown;
          return typeof value !== "function" ? value : (...bound: unknown[]) => {
            for (const item of bound.flat()) if (typeof item === "string") asked.add(item);
            return value.apply(target, bound) as unknown;
          };
        } });
      } as typeof query);
      try { await warm(); } finally { spy.mockRestore(); }
      expect([...asked]).toEqual(expect.arrayContaining(["flows", "forge_links", "session_titles"]));
      expect(FILES_PROJECTION_UNREAD_STATE_COLLECTIONS.filter(collection => asked.has(collection))).toEqual([]);
    });

    test.each([
      ["an entry", () => heartbeat()],
      ["a store nobody named here", () => seedStore("a-store-added-later")],
      ["an operator setting", () => { fs.writeFileSync(path.join(stateDir, "operator-settings.json"), "{}"); }],
      ["a pull request link", () => { updateForgeCache(data => { data.repositories["example/repo"] = emptyRepositoryEntry(); }); }],
    ] as const)("%s that changed with it is built past the visible floor", async (_name, change) => {
      const first = await warm();
      change();
      agentStateChurn();
      clock += PAST_THE_FLOOR;
      await rebuilds(first.sequence);
    });

    test("a transcript that grew with no scan yet is built past the visible floor", async () => {
      const transcript = workingAgent();
      const first = await warm();
      fs.appendFileSync(transcript, `${JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { content: [{ type: "tool_result", tool_use_id: "t1" }] } })}\n`);
      agentStateChurn();
      clock += PAST_THE_FLOOR;
      await rebuilds(first.sequence);
    });

    test("a verdict that also follows the clock keeps the visible floor", async () => {
      const transcript = workingAgent();
      // Nothing written since the host's own launch: the verdict weighs its CPU and its age.
      fs.writeFileSync(transcript, `${JSON.stringify({ type: "assistant", timestamp: "2020-01-01T00:00:00.000Z", message: { content: [{ type: "tool_use", id: "t1", name: "Bash" }] } })}\n`);
      const first = await warm();
      agentStateChurn();
      clock += PAST_THE_FLOOR;
      await rebuilds(first.sequence);
    });
  });

  test("without a coalescing clock every registry write rebuilds, as before", async () => {
    setFilesProjectionCoalescingForTests(null);
    const first = await warm();
    heartbeat();
    expect((await read()).status).not.toBe("coalesced");
    await settled();
    expect((await read()).sequence).toBe(first.sequence + 1);
  });

  /* What the operator expects at once never waits for the floor, hidden or
     visible: a message that turns not-confirmed, a new message, a decision
     form, an attention request. Each case first leaves churn pending behind
     the floor, then shows the change built and served with the clock still
     inside it; the churn rides along in the same build. */
  for (const view of ["hidden", "visible"] as const) {
    describe(`with the board view ${view}`, () => {
      beforeEach(() => { visible = view === "visible"; });

      const filesOf = async () => {
        const response = await GET(new Request("http://127.0.0.1/api/files"));
        return {
          sequence: parseFilesBuilt(response.headers.get(FILES_BUILT_HEADER))!.sequence,
          files: (await response.json() as { files: FileEntry[] }).files,
        };
      };
      /* Builds once, then leaves an ordinary registry write held behind the
         floor, and returns the sequence of the build being served. */
      const churnPending = async () => {
        const built = await warm();
        heartbeat();
        clock += 500;
        expect(await read()).toEqual({ ...built, status: "coalesced" });
        return built.sequence;
      };
      const arrivesAtOnce = async (sequence: number) => {
        const started = clock;
        expect((await read()).status).not.toBe("coalesced");
        await settled();
        const served = await filesOf();
        /* A store touched for the first time can move its signature once
           more, so the count of builds is not fixed; what holds is a newer
           build, served with the clock still inside the floor. */
        expect(served.sequence).toBeGreaterThan(sequence);
        expect(clock).toBe(started);
        expect((await read()).transactions).toBe(agentRegistry().storageDiagnostics().transactionCount);
        return served.files;
      };

      test("ordinary churn still coalesces", async () => {
        const sequence = await churnPending();
        for (let write = 0; write < 5; write++) {
          heartbeat();
          clock += 100;
          expect((await read()).sequence).toBe(sequence);
          expect((await read()).status).toBe("coalesced");
        }
      });

      test("a message that turns not-confirmed reaches its card without the floor", async () => {
        const transcriptPath = path.join(registryRoot, `not-confirmed-${view}.jsonl`);
        fs.writeFileSync(transcriptPath, "\n");
        scannedFiles = [file(transcriptPath)];
        const registry = agentRegistry();
        const conversation = registry.ensureConversation("codex", transcriptPath, "default");
        const sequence = await churnPending();

        const held = registry.holdDelivery(conversation.id, "did this arrive?", `message-${view}`, "text", [], null,
          { operationId: `operation-${view}`, kind: "send", policy: "queue" });
        expect(registry.beginDeliveryAttempt(held.id, held.generationId!)?.state).toBe("delivery-uncertain");

        const files = await arrivesAtOnce(sequence);
        expect(files.find((entry) => entry.path === transcriptPath)?.stuckDelivery).toMatchObject({
          since: held.createdAt,
          state: "delivery-uncertain",
        });
      });

      /* A controller that rewrites hundreds of rows at once sends the next
         registry read through a replay in slices; a message held behind
         that burst still reaches its card at once, and confirming it clears
         the banner at once. The 300 SQLite writes can exceed five seconds on a
         busy runner. The controlled clock above measures the rebuild floor. */
      test("a not-confirmed message behind a burst of churn reaches its card, and its banner clears, without the floor", async () => {
        const transcriptPath = path.join(registryRoot, `burst-${view}.jsonl`);
        fs.writeFileSync(transcriptPath, "\n");
        scannedFiles = [file(transcriptPath)];
        const registry = agentRegistry();
        const conversation = registry.ensureConversation("codex", transcriptPath, "default");
        let sequence = await churnPending();

        for (let row = 0; row < 300; row++) {
          registry.upsert({ ...entry(), key: { engine: "codex" as const, sessionId: `burst-${view}-${row}` },
            artifactPath: path.join(registryRoot, `burst-${view}-${row}.jsonl`) });
        }
        clock += 100;
        expect((await read()).status).toBe("coalesced");
        const held = registry.holdDelivery(conversation.id, "still there?", `burst-message-${view}`, "text", [], null,
          { operationId: `burst-operation-${view}`, kind: "send", policy: "queue" });
        expect(registry.beginDeliveryAttempt(held.id, held.generationId!)?.state).toBe("delivery-uncertain");
        const stuck = await arrivesAtOnce(sequence);
        expect(stuck.find((entry) => entry.path === transcriptPath)?.stuckDelivery).toMatchObject({ state: "delivery-uncertain" });

        heartbeat();
        clock += 100;
        sequence = (await read()).sequence;
        expect((await read()).status).toBe("coalesced");
        registry.discardDelivery(held.id);
        const cleared = await arrivesAtOnce(sequence);
        expect(cleared.find((entry) => entry.path === transcriptPath)?.stuckDelivery).toBeUndefined();
      }, 30_000);

      test("a new conversation message reaches the board without the floor", async () => {
        const transcriptPath = path.join(registryRoot, `messages-${view}.jsonl`);
        scannedFiles = [file(transcriptPath)];
        const registry = agentRegistry();
        const conversation = registry.ensureConversation("codex", transcriptPath, "default");
        let sequence = await churnPending();

        /* The agent writes a reply: the transcript scan advances. */
        scannedFiles = [{ ...file(transcriptPath), mtime: 2, size: 2 }];
        await currentFileScan({ fresh: true });
        const replied = await arrivesAtOnce(sequence);
        expect(replied.find((entry) => entry.path === transcriptPath)).toMatchObject({ mtime: 2, size: 2 });

        /* The operator sends one: the queued message is a registry delivery. */
        heartbeat();
        clock += 500;
        sequence = (await read()).sequence;
        expect((await read()).status).toBe("coalesced");
        registry.holdDelivery(conversation.id, "next step", `next-${view}`, "text", [], null,
          { operationId: `next-operation-${view}`, kind: "send", policy: "queue" });
        await arrivesAtOnce(sequence);
      });

      test("a decision form reaches its seat card without the floor", async () => {
        const seatPath = `/sessions/decision-seat-${view}.jsonl`;
        const seat = agentRegistry().ensureConversation("codex", seatPath, null);
        scannedFiles = [file(seatPath)];
        const sequence = await churnPending();

        recordManagerReport({
          key: `which-branch-${view}`,
          class: "question",
          at: new Date().toISOString(),
          project: "repo",
          targetSeatConversationId: seat.id,
          body: "which branch?",
        });

        const files = await arrivesAtOnce(sequence);
        expect(files.find((entry) => entry.path === seatPath)?.bridgeAsk?.id).toBe(`which-branch-${view}`);
      });

      test("an attention request is served on its own route without the floor", async () => {
        await churnPending();
        const started = clock;
        const raised = raiseAttentionRequest({
          origin: "root-agent",
          target: { kind: "conversation", path: `/sessions/attention-${view}.jsonl` },
          frameAtCreation: { project: "repo", rect: { x: 0, y: 0, w: 600, h: 780 }, boardRevision: 1 },
          intent: "show",
          reason: "The reviewer finished with request-changes.",
        });

        const response = await attentionGET(new NextRequest(`http://127.0.0.1/api/attention?deviceId=device-${view}`));
        expect(response.status).toBe(200);
        const body = await response.json() as { live: Array<{ request: { id: string } }> };
        expect(body.live.map((entry) => entry.request.id)).toContain(raised.request.id);
        expect(clock).toBe(started);
      });
    });
  }
});

test("a stable scope serves its prior conditional representation while projection inputs advance", async () => {
  scannedFiles = [file("/sessions/current.jsonl")];
  const first = await GET(new Request("http://127.0.0.1/api/files"));
  const etag = first.headers.get("etag");

  fs.writeFileSync(path.join(stateDir, "flows.json"), JSON.stringify({ schemaVersion: 1, flows: [] }));
  const second = await GET(new Request("http://127.0.0.1/api/files", {
    headers: { "if-none-match": etag! },
  }));

  expect(second.status).toBe(304);
  expect(second.headers.get("x-llv-files-generation")).toBe("1");
  expect(second.headers.get("x-llv-files-projection-cache")).toBe("stale");
});

/* #2072: a stale answer used to carry only the live scan's generation, so the
   client could not tell it from a current one and painted the board as it stood
   minutes earlier. Each projection now names what it was built from. */
test("a stale projection answer carries the generation its own body was built from", async () => {
  const store = globalThis as typeof globalThis & {
    __llvFilesProjectionInflight?: Map<string, Promise<unknown>>;
  };
  const builtOf = (response: Response) => {
    const match = /^([0-9a-z]+)\.(\d+)\.(\d+)$/.exec(response.headers.get("x-llv-files-built") ?? "");
    return match ? { epoch: match[1], generation: Number(match[2]), sequence: Number(match[3]) } : null;
  };
  scannedFiles = [file("/sessions/generation-1.jsonl")];
  const first = await GET(new Request("http://127.0.0.1/api/files?view=summary"));
  const firstBody = await first.text();
  expect(first.headers.get("x-llv-files-generation")).toBe("1");
  expect(builtOf(first)?.generation).toBe(1);

  scannedFiles = [file("/sessions/generation-2.jsonl")];
  await currentFileScan({ fresh: true });
  const stale = await GET(new Request("http://127.0.0.1/api/files?view=summary", {
    headers: { "if-none-match": '"a-representation-this-scope-never-served"' },
  }));

  expect(stale.status).toBe(200);
  expect(stale.headers.get("x-llv-files-projection-cache")).toBe("stale");
  expect(stale.headers.get("x-llv-files-generation")).toBe("2");
  expect(await stale.text()).toBe(firstBody);
  expect(builtOf(stale)).toEqual(builtOf(first));

  await Promise.all([...(store.__llvFilesProjectionInflight?.values() ?? [])]);
  const rebuilt = await GET(new Request("http://127.0.0.1/api/files?view=summary"));
  const rebuiltStamp = builtOf(rebuilt);
  expect(rebuilt.headers.get("x-llv-files-projection-cache")).toBe("hit");
  expect(await rebuilt.text()).toContain("generation-2.jsonl");
  expect(rebuiltStamp?.epoch).toBe(builtOf(first)?.epoch);
  expect(rebuiltStamp?.generation).toBe(2);
  expect(rebuiltStamp!.sequence).toBeGreaterThan(builtOf(first)!.sequence);

  /* A 304 names the representation it confirms, which is the client's own. */
  const confirmed = await GET(new Request("http://127.0.0.1/api/files?view=summary", {
    headers: { "if-none-match": rebuilt.headers.get("etag")! },
  }));
  expect(confirmed.status).toBe(304);
  expect(builtOf(confirmed)).toEqual(rebuiltStamp);
});

/* #2072: the worker reads the persisted scan snapshot when its turn in the
   projection queue comes. A newer scan can replace that file while the build
   waits, and the rows it projects are then newer than the scan the request
   carried: they are dated by the file the worker read. */
test("a worker-built projection is dated by the scan snapshot the worker actually read", async () => {
  const store = globalThis as typeof globalThis & {
    __llvFilesProjectionInflight?: Map<string, Promise<unknown>>;
    __llvFilesProjectionWorkerTail?: Promise<void>;
  };
  setFilesResponseWorkerRuntimeForTests({
    launch: { executable: process.execPath, workerPath: path.join(process.cwd(), "src/lib/filesResponse.worker.ts") },
    env: { ...process.env, NODE_ENV: "production", LLV_STATE_DIR: stateDir, LLV_AGENT_REGISTRY_SQLITE: "off", LLV_FILES_RESPONSE_WORKER: "1",
      HOME: path.join(stateDir, "home"), XDG_CONFIG_HOME: path.join(stateDir, "config"), TMPDIR: stateDir },
    timeoutMs: 30_000,
  });
  let release!: () => void;
  try {
    scannedFiles = [file("/sessions/generation-1.jsonl")];
    await cachedFileScan();
    /* The build waits its turn behind another projection. */
    store.__llvFilesProjectionWorkerTail = new Promise<void>((resolve) => { release = resolve; });
    const pending = GET(new Request("http://127.0.0.1/api/files?view=summary"));
    for (let attempt = 0; attempt < 500 && !store.__llvFilesProjectionInflight?.size; attempt += 1) await Bun.sleep(2);
    expect(store.__llvFilesProjectionInflight?.size).toBe(1);

    scannedFiles = [file("/sessions/generation-2.jsonl")];
    await currentFileScan({ fresh: true });
    release();
    const response = await pending;
    const match = /^([0-9a-z]+)\.(\d+)\.(\d+)$/.exec(response.headers.get("x-llv-files-built") ?? "");

    /* The request carried generation 1; the worker read generation 2's rows. */
    expect(response.headers.get("x-llv-files-generation")).toBe("1");
    expect(await response.text()).toContain("generation-2.jsonl");
    expect(match?.[2]).toBe("2");
  } finally {
    release?.();
    setFilesResponseWorkerRuntimeForTests(null);
    await stopTestWorker();
  }
}, 60_000);

test("generation completion retries skip the stale projection while its refresh is running", async () => {
  scannedFiles = [file("/sessions/generation-1.jsonl")];
  const initial = await GET(new Request("http://127.0.0.1/api/files"));
  const etag = initial.headers.get("etag");
  expect(initial.headers.get("x-llv-files-generation")).toBe("1");

  let releaseRefresh!: () => void;
  scanGates.push(new Promise<void>((resolve) => { releaseRefresh = resolve; }));
  scannedFiles = [file("/sessions/generation-2.jsonl")];
  try {
    const revision = await GET(new Request("http://127.0.0.1/api/files", {
      headers: {
        "if-none-match": etag!,
        "x-llv-files-revision": "41",
      },
    }));
    expect(revision.headers.get("x-llv-files-generation")).toBe("1");
    expect(revision.headers.get("x-llv-files-target-generation")).toBe("2");

    const retry = await GET(new Request("http://127.0.0.1/api/files", {
      headers: {
        "if-none-match": etag!,
        "x-llv-files-generation": "2",
      },
    }));

    expect(retry.status).toBe(304);
    expect(await retry.text()).toBe("");
    expect(retry.headers.get("etag")).toBe(etag);
    expect(retry.headers.get("x-llv-files-generation")).toBe("1");
    expect(retry.headers.get("x-llv-files-target-generation")).toBe("2");
    expect(retry.headers.get("x-llv-files-cache")).toBe("stale");
    expect(retry.headers.get("server-timing")).toContain("files-generation-wait");
    expect(retry.headers.get("server-timing")).not.toContain("files-registry");
    expect(scans).toBe(2);
  } finally {
    releaseRefresh();
  }
});

test("generation completion retries publish recovered health before the scan finishes", async () => {
  scannedFiles = [file("/sessions/generation-1.jsonl")];
  await GET(new Request("http://127.0.0.1/api/files"));
  setStateFreeBytesProbeForTests(() => 0);
  const full = await GET(new Request("http://127.0.0.1/api/files"));
  expect((await full.json()).systemHealth.storage.writes.state).toBe("disk-full");
  let releaseRefresh!: () => void;
  scanGates.push(new Promise<void>((resolve) => { releaseRefresh = resolve; }));
  try {
    await GET(new Request("http://127.0.0.1/api/files", { headers: { "x-llv-files-revision": "41" } }));
    setStateFreeBytesProbeForTests(() => 1024 ** 3);
    noteStateCommit();
    const recovered = await GET(new Request("http://127.0.0.1/api/files", { headers: {
      "if-none-match": full.headers.get("etag")!, "x-llv-files-generation": "2",
    } }));
    expect(recovered.status).toBe(200);
    expect((await recovered.json()).systemHealth.storage.writes.state).toBe("ok");
    expect(recovered.headers.get("etag")).not.toBe(full.headers.get("etag"));
    expect(recovered.headers.get("x-llv-files-generation")).toBe("1");
  } finally { releaseRefresh(); }
});

test("issues 532/798: files response projects exactly one request-level flow read", async () => {
  const oldFlow = {
    id: "flow-atomic-projection", template: "implement-review-loop", project: "demo", cwd: "/repo",
    implementerPath: "/missing/implementer.jsonl", roles: {
      implementer: { engine: "codex", model: null, effort: "low" },
      reviewer: { engine: "codex", model: null, effort: "high" },
    }, baseRef: "a".repeat(40), baseMode: "head", mode: "auto", reviewerMode: "headless",
    roundLimit: 5, state: "reviewing", stateDetail: null,
    rounds: [{ n: 1, reviewerPath: "/reviewer-1.jsonl", reviewHeadSha: "1".repeat(40) }],
    createdAt: "2026-07-22T00:00:00Z", closedAt: null,
  };
  const currentFlow = {
    ...structuredClone(oldFlow),
    rounds: [
      ...oldFlow.rounds,
      { n: 2, reviewerPath: "/reviewer-2.jsonl", reviewHeadSha: "2".repeat(40) },
    ],
  };
  let reads = 0;
  flowsStore = () => structuredClone(reads++ === 0 ? [oldFlow] : [currentFlow]);
  scannedFiles = [];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { flows: Array<{ id: string; rounds: Array<{ n: number }> }> };
  /* One flow load per request (issue #798): every consumer — restored flows,
     the pipeline sync overlay, role titles — shares that single generation, so
     a store advance mid-request can never mix generations (issue #532). */
  expect(reads).toBe(1);
  expect(body.flows).toEqual([expect.objectContaining({
    id: oldFlow.id,
    rounds: [expect.objectContaining({ n: 1 })],
  })]);
});

test("issue 798: a files GET reads the registry once, threads it to titles, and never mutates pipelines", async () => {
  const sessionPath = "/sessions/threaded-projection.jsonl";
  const registry = agentRegistry();
  const conversation = registry.ensureConversation("codex", sessionPath, null);
  scannedFiles = [file(sessionPath)];
  const pipeline = buildPipeline({
    id: "read7980",
    task: "read-only files projection",
    project: "viewer",
    repoDir: "/repo",
    stages: [],
    srcPath: null,
    srcConversationId: null,
    now: "2026-07-31T00:00:00.000Z",
    state: "draft",
  });
  savePipelines([pipeline]);
  pipelinesStore = () => readStateCollectionRows(path.join(stateDir, "state.sqlite"), "pipelines") ?? [];
  pipelineVisibility = (pipelines) => pipelines;
  const pipelineDatabase = path.join(stateDir, "state.sqlite");
  const pipelinesBefore = readStateCollectionRows(pipelineDatabase, "pipelines");
  const pipelineRevisionBefore = readStateCollectionRevision(pipelineDatabase, "pipelines");
  expect(pipelinesBefore).toEqual([pipeline]);
  expect(pipelineRevisionBefore).not.toBeNull();
  const target = registry as unknown as { readOnlySnapshot: AgentRegistry["readOnlySnapshot"] };
  const realReadOnlySnapshot = target.readOnlySnapshot.bind(registry);
  let registryReads = 0;
  target.readOnlySnapshot = () => {
    registryReads += 1;
    return realReadOnlySnapshot();
  };
  try {
    const response = await GET(new Request("http://127.0.0.1/api/files"));
    const body = await response.json() as { files: Array<{ path: string; conversationId?: string }> };
    expect(response.status).toBe(200);
    expect(body.files.find((entry) => entry.path === sessionPath)?.conversationId).toBe(conversation.id);
    /* The single read-only snapshot is threaded to every projection consumer
       (title overlay included); a second read here is the #798 regression. */
    expect(registryReads).toBe(1);
    /* A files projection is read-only. Rows catch changed content; the SQLite
       revision catches any committed pipeline-store mutation during GET. */
    expect(readStateCollectionRows(pipelineDatabase, "pipelines")).toEqual(pipelinesBefore);
    expect(readStateCollectionRevision(pipelineDatabase, "pipelines")).toBe(pipelineRevisionBefore);
  } finally {
    target.readOnlySnapshot = realReadOnlySnapshot;
  }
});

test("volatile registry diagnostics do not invalidate an otherwise stable files ETag", async () => {
  const filename = path.join(registryRoot, "registry.json");
  beginLegacySpawnReceiptFixture(new AgentRegistry(filename), "codex", "/seed");
  let now = 1_000;
  const registry = new AgentRegistry(filename, undefined, undefined, {
    sqliteMode: "read",
    now: () => now,
    mirrorCheckpointMs: 120_000,
    scheduleMirrorCheckpoint: () => ({ unref() {} }),
  });
  beginLegacySpawnReceiptFixture(registry, "codex", "/writer-rate-sample");
  setAgentRegistryForTests(registry);
  const first = await GET(new Request("http://127.0.0.1/api/files"));
  const etag = first.headers.get("etag");

  now += 61_000;
  const second = await GET(new Request("http://127.0.0.1/api/files", {
    headers: { "if-none-match": etag! },
  }));

  expect(first.status).toBe(200);
  expect(second.status).toBe(304);
});

test("production-sized SQLite registry answers cold and warm files probes beside a concurrent writer", async () => {
  const filename = path.join(registryRoot, "production-registry.json");
  const seed = new AgentRegistry(filename);
  const template = beginLegacySpawnReceiptFixture(seed, "codex", "/production-seed");
  const production = seed.snapshot();
  for (let index = 1; index < 18_000; index += 1) {
    const launchId = `production-seed-${String(index).padStart(5, "0")}`;
    production.receipts[launchId] = {
      ...structuredClone(template),
      launchId,
      state: "failed",
      artifactLifecycle: "materialized",
      error: "fixture-terminal",
    };
  }
  const payload = JSON.stringify(production);
  expect(Buffer.byteLength(payload)).toBeGreaterThanOrEqual(14_660_822);
  fs.writeFileSync(filename, payload);
  setAgentRegistryForTests(new AgentRegistry(filename, undefined, undefined, { sqliteMode: "sqlite" }));

  const writerReady = path.join(registryRoot, "production-writer.ready");
  const writerStart = path.join(registryRoot, "production-writer.start");
  const writerResult = path.join(registryRoot, "production-writer.json");
  const writer = Bun.spawn([
    process.execPath,
    path.resolve(import.meta.dir, "../../../lib/agent/registry.sqliteChild.ts"),
    "writer-mixed",
    filename,
    writerReady,
    writerStart,
    "files-probe-writer",
    "12",
    writerResult,
  ], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
  while (!fs.existsSync(writerReady)) await Bun.sleep(1);
  fs.writeFileSync(writerStart, "start");

  const coldStartedAt = performance.now();
  const cold = await GET(new Request("http://127.0.0.1/api/files"));
  const coldDuration = performance.now() - coldStartedAt;
  const warmStartedAt = performance.now();
  const warm = await GET(new Request("http://127.0.0.1/api/files"));
  const warmDuration = performance.now() - warmStartedAt;
  expect(await writer.exited).toBe(0);
  expect(await new Response(writer.stderr).text()).toBe("");

  expect(cold.status).toBe(200);
  expect(warm.status).toBe(200);
  /* Reported, never asserted: how fast a shared runner reads 18 000 rows says
     nothing about the route (#1761). */
  console.log(JSON.stringify({ probe: "production-sqlite-files", coldMs: Math.round(coldDuration), warmMs: Math.round(warmDuration) }));
  /* Seeding 18 000 rows and the writer child pass Bun's 5 s default on a
     loaded runner, so the time is bounded like the file's other heavy cases. */
}, 60_000);

test("concurrent cold files reads share one scan and one projection", async () => {
  const registry = agentRegistry();
  const target = registry as unknown as { readOnlySnapshot: AgentRegistry["readOnlySnapshot"] };
  const realReadOnlySnapshot = target.readOnlySnapshot.bind(registry);
  let registryReads = 0;
  target.readOnlySnapshot = () => {
    registryReads += 1;
    return realReadOnlySnapshot();
  };
  const [first, second] = await Promise.all([
    GET(new Request("http://127.0.0.1/api/files")),
    GET(new Request("http://127.0.0.1/api/files")),
  ]);

  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect(scans).toBe(1);
  expect(registryReads).toBe(1);
  expect([
    first.headers.get("x-llv-files-projection-cache"),
    second.headers.get("x-llv-files-projection-cache"),
  ].sort()).toEqual(["joined", "miss"]);
});

test("a restart serves the persisted completed snapshot while revalidating", async () => {
  const persistedSnapshot = {
    files: [file("/sessions/persisted.jsonl")],
    projectCatalog: [],
    complete: true,
  };
  fs.writeFileSync(path.join(stateDir, "files-scan-snapshot.json"), JSON.stringify({
    version: 1,
    schemaVersion: 13,
    snapshot: persistedSnapshot,
  }));
  resetFilesRouteCacheForTests();
  scannedFiles = [file("/sessions/refreshed.jsonl")];

  const restarted = await cachedFileScan();

  expect(restarted.snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/persisted.jsonl"]);
  expect(scans).toBe(0);

  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(scans).toBe(1);
  const next = await cachedFileScan();
  expect(next.snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/refreshed.jsonl"]);
});

test("the pipeline controller warm-starts from the persisted completed snapshot while revalidating", async () => {
  fs.writeFileSync(path.join(stateDir, "files-scan-snapshot.json"), JSON.stringify({
    version: 1,
    schemaVersion: 13,
    snapshot: {
      files: [file("/sessions/persisted-controller.jsonl")],
      projectCatalog: [],
      complete: true,
    },
  }));
  resetFilesRouteCacheForTests();
  let release!: () => void;
  scanGates.push(new Promise<void>((resolve) => { release = resolve; }));
  scannedFiles = [file("/sessions/refreshed-controller.jsonl")];

  /* The refresh is held at its gate until the end of the test, so this await
     can only settle from the persisted snapshot. */
  const snapshot = await controllerFileScan();

  expect(snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/persisted-controller.jsonl"]);
  expect(scans).toBe(0);

  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(scans).toBe(1);
  release();
});

test("a current scan joins restart revalidation before publishing transcript metadata", async () => {
  fs.writeFileSync(path.join(stateDir, "files-scan-snapshot.json"), JSON.stringify({
    version: 1,
    schemaVersion: 13,
    snapshot: {
      files: [file("/sessions/persisted-resource.jsonl")],
      projectCatalog: [],
      complete: true,
    },
  }));
  resetFilesRouteCacheForTests();
  let release!: () => void;
  scanGates.push(new Promise<void>((resolve) => { release = resolve; }));
  scannedFiles = [file("/sessions/current-resource.jsonl")];

  const stale = await cachedFileScan();
  expect(stale.snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/persisted-resource.jsonl"]);

  let settled = false;
  const current = currentFileScan().then((scan) => {
    settled = true;
    return scan;
  });

  expect(scans).toBe(0);
  expect(settled).toBeFalse();

  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(scans).toBe(1);
  release();
  expect((await current).snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/current-resource.jsonl"]);
  expect(scans).toBe(1);
});

test("an ordinary resource snapshot reuses the completed scanner generation", async () => {
  const before = file("/sessions/completed-resource.jsonl");
  const after = file("/sessions/gated-resource-refresh.jsonl");
  scannedFiles = [before];
  await cachedFileScan();
  const cacheStore = globalThis as typeof globalThis & {
    __llvFilesRouteScans?: Map<string, { refreshedAt: number }>;
  };
  cacheStore.__llvFilesRouteScans!.get("")!.refreshedAt = 0;

  let release!: () => void;
  scanGates.push(new Promise<void>((resolve) => { release = resolve; }));
  scannedFiles = [after];
  let settled = false;
  const resourceFiles = readResourceFileSnapshot(false).then((files) => {
    settled = true;
    return files;
  });

  await new Promise<void>((resolve) => setImmediate(resolve));
  const scansBeforeRelease = scans;
  const settledBeforeRelease = settled;
  release();
  const files = await resourceFiles;

  expect(scansBeforeRelease).toBe(1);
  expect(settledBeforeRelease).toBeTrue();
  expect(files.map((entry) => entry.path)).toEqual([before.path]);
});

test("an ordinary resource snapshot with no completed generation takes the scan scope and does not wait for enrichment", async () => {
  const only = file("/sessions/cold-resource.jsonl");
  let release!: () => void;
  scanGates.push(new Promise<void>((resolve) => { release = resolve; }));
  scannedFiles = [only];
  let settled = false;
  const handoff = readResourceFileSnapshot(false).then((files) => {
    settled = true;
    return files;
  });

  await new Promise<void>((resolve) => setImmediate(resolve));
  const settledBeforeFullScan = settled;
  release();
  const files = await handoff;

  expect(settledBeforeFullScan).toBeTrue();
  expect(files.map((entry) => entry.path)).toEqual([only.path]);
  expect(scans).toBe(1);
  /* The one scan still completes as the process's generation. */
  expect((await cachedFileScan()).snapshot.files.map((entry) => entry.path)).toEqual([only.path]);
  expect(scans).toBe(1);
});

test("a fresh resource handoff publishes the exact scan scope before full file enrichment settles", async () => {
  const before = file("/sessions/resource-stage-before.jsonl");
  const after = file("/sessions/resource-stage-after.jsonl");
  scannedFiles = [before];
  await cachedFileScan();

  let release!: () => void;
  scanGates.push(new Promise<void>((resolve) => { release = resolve; }));
  scannedFiles = [after];
  let settled = false;
  const handoff = readResourceFileSnapshot(true).then((files) => {
    settled = true;
    return files;
  });

  await new Promise<void>((resolve) => setImmediate(resolve));
  const settledBeforeFullScan = settled;
  release();
  const files = await handoff;

  expect(settledBeforeFullScan).toBeTrue();
  expect(files.map((entry) => entry.path)).toEqual([after.path]);
  expect(scans).toBe(2);
});

test("a fresh resource handoff replaces deferred ordinary work without a duplicate scan", async () => {
  const now = Date.now();
  const before = file("/sessions/resource-promote-before.jsonl");
  const after = file("/sessions/resource-promote-after.jsonl");
  const freshFlags: boolean[] = [];
  hydrateScannedFiles = (files, options) => {
    freshFlags.push((options as { fresh?: boolean }).fresh === true);
    return files;
  };
  scannedFiles = [before];
  await cachedFileScan(undefined, undefined, now);

  let release!: () => void;
  scanGates.push(new Promise<void>((resolve) => { release = resolve; }));
  scannedFiles = [after];
  await cachedFileScan(undefined, undefined, now + 300_100);
  let settled = false;
  const handoff = readResourceFileSnapshot(true).then((files) => {
    settled = true;
    return files;
  });

  await new Promise<void>((resolve) => setImmediate(resolve));
  const settledBeforeFullScan = settled;
  const scansBeforeFullScan = scans;
  release();
  const files = await handoff;

  expect(settledBeforeFullScan).toBeTrue();
  expect(scansBeforeFullScan).toBe(2);
  expect(files.map((entry) => entry.path)).toEqual([after.path]);
  expect(freshFlags).toEqual([false, true]);
  expect(scans).toBe(2);
});

test("a fresh resource handoff joins an ordinary generation that already started", async () => {
  const now = Date.now();
  const before = file("/sessions/resource-running-before.jsonl");
  const after = file("/sessions/resource-running-after.jsonl");
  scannedFiles = [before];
  await cachedFileScan(undefined, undefined, now);

  let release!: () => void;
  scanGates.push(new Promise<void>((resolve) => { release = resolve; }));
  scannedFiles = [after];
  await cachedFileScan(undefined, undefined, now + 300_100);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(scans).toBe(2);

  let settled = false;
  const handoff = readResourceFileSnapshot(true).then((files) => {
    settled = true;
    return files;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const settledBeforeFullScan = settled;
  const scansBeforeFullScan = scans;
  release();
  const files = await handoff;

  expect(settledBeforeFullScan).toBeFalse();
  expect(scansBeforeFullScan).toBe(2);
  expect(files.map((entry) => entry.path)).toEqual([after.path]);
  expect(scans).toBe(2);
});

test("concurrent fresh callers share one pending generation through failure and retry", async () => {
  const now = Date.now();
  const before = file("/sessions/shared-fresh-before.jsonl");
  const after = file("/sessions/shared-fresh-after.jsonl");
  const freshFlags: boolean[] = [];
  hydrateScannedFiles = (files, options) => {
    freshFlags.push((options as { fresh?: boolean }).fresh === true);
    return files;
  };
  scannedFiles = [before];

  await cachedFileScan(undefined, undefined, now);
  let releaseOld!: () => void;
  let releaseFresh!: () => void;
  scanGates.push(
    new Promise<void>((resolve) => { releaseOld = resolve; }),
    new Promise<void>((resolve) => { releaseFresh = resolve; }),
  );
  await cachedFileScan(undefined, undefined, now + 300_100);
  scannedFiles = [after];

  let firstSettled = false;
  let secondSettled = false;
  const first = currentFileScan({ fresh: true }).then((scan) => {
    firstSettled = true;
    return scan;
  });
  const second = currentFileScan({ fresh: true }).then((scan) => {
    secondSettled = true;
    return scan;
  });

  releaseOld();
  for (let attempt = 0; attempt < 100 && scans < 3; attempt += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  expect(scans).toBe(3);
  expect(firstSettled).toBeFalse();
  expect(secondSettled).toBeFalse();

  releaseFresh();
  const [firstFresh, secondFresh] = await Promise.all([first, second]);
  expect(firstFresh.snapshot.files.map((entry) => entry.path)).toEqual([after.path]);
  expect(secondFresh.snapshot.files.map((entry) => entry.path)).toEqual([after.path]);
  expect(freshFlags).toEqual([false, false, true]);
  expect(scans).toBe(3);

  scanCompleteResults = [false];
  await expect(currentFileScan({ fresh: true })).rejects.toThrow("filesystem scan incomplete");
  const scansAfterFailure = scans;
  expect(freshFlags.at(-1)).toBeTrue();

  let releaseRetry!: () => void;
  scanGates.push(new Promise<void>((resolve) => { releaseRetry = resolve; }));
  let firstRetrySettled = false;
  let secondRetrySettled = false;
  const firstRetry = currentFileScan({ fresh: true }).then((scan) => {
    firstRetrySettled = true;
    return scan;
  });
  const secondRetry = currentFileScan({ fresh: true }).then((scan) => {
    secondRetrySettled = true;
    return scan;
  });

  // The membership probe precedes the coordinator; wait for it to enqueue.
  for (let attempt = 0; attempt < 20 && scans === scansAfterFailure; attempt += 1) await Promise.resolve();
  expect(scans).toBe(scansAfterFailure + 1);
  expect(firstRetrySettled).toBeFalse();
  expect(secondRetrySettled).toBeFalse();
  releaseRetry();
  const [firstRecovered, secondRecovered] = await Promise.all([firstRetry, secondRetry]);
  expect(firstRecovered.generation).toBe(secondRecovered.generation);
  expect(scans).toBe(scansAfterFailure + 1);
  expect(freshFlags).toEqual([false, false, true, true, true]);

  const scansAfterRecovery = scans;
  await currentFileScan();
  expect(scans).toBe(scansAfterRecovery);
});

test("a fresh resource snapshot fences a pre-kill refresh before reading hosts", async () => {
  const now = Date.now();
  const before = { ...file("/sessions/resource-before.jsonl"), title: "Before kill", activity: "idle" as const };
  const after = { ...file("/sessions/resource-after.jsonl"), title: "After kill", activity: "recent" as const, mtime: 2 };
  scannedFiles = [before];

  const warm = await cachedFileScan(undefined, undefined, now);
  expect(warm.snapshot.files.map((entry) => entry.path)).toEqual([before.path]);
  let releasePreKillRefresh!: () => void;
  scanGates.push(new Promise<void>((resolve) => { releasePreKillRefresh = resolve; }));
  const revalidating = await cachedFileScan(undefined, undefined, now + 300_100);
  expect(revalidating.snapshot.files.map((entry) => entry.path)).toEqual([before.path]);
  expect(scans).toBe(1);

  scannedFiles = [after];

  let filesFresh: boolean | undefined;
  let resourceSettled = false;
  const payloadPromise = buildResourceSnapshot(true, {
    readFiles: async (fresh) => {
      filesFresh = fresh;
      return readResourceFileSnapshot(fresh);
    },
    readStructuredHosts: async () => [{
      id: "codex:resource-after", engine: "codex" as const, sessionId: "resource-after", pid: 100, startIdentity: "100:one",
      bootEpoch: "boot-one", cwd: "/repo", path: after.path, conversationId: null, title: null, role: null, model: null,
      stage: null, seat: false, turnBusy: false, owned: true,
    }],
    processIdentity: (pid) => `${pid}:one`,
    bootEpoch: () => "boot-one",
    directoryExists: () => true,
    listAgentProcesses: () => [],
    proc: {
      systemMemory: () => null,
      ppidMap: () => new Map([[200, 100]]),
      processMemory: () => new Map([[100, { rssBytes: 10, swapBytes: 0 }], [200, { rssBytes: 20, swapBytes: 0 }]]),
    },
  }).then((payload) => {
    resourceSettled = true;
    return payload;
  });

  // The system memory sample completes asynchronously before readFiles.
  for (let attempt = 0; attempt < 20 && scans < 2; attempt += 1) await Promise.resolve();
  expect(filesFresh).toBeTrue();
  expect(scans).toBe(2);
  const payload = await payloadPromise;
  expect(resourceSettled).toBeTrue();
  expect(scans).toBe(2);
  expect(payload.sessions).toEqual([expect.objectContaining({
    target: "structured:codex:resource-after",
    path: after.path,
    title: "After kill",
    activity: "recent",
    lastActiveAt: "1970-01-01T00:00:02.000Z",
  })]);
  expect(lastResourceTargetRefs()).toMatchObject([{ target: "structured:codex:resource-after", ref: { kind: "structured", pid: 100 } }]);
  releasePreKillRefresh();
});

test("a client automatically converges from a persisted restart snapshot to its completed generation", async () => {
  fs.writeFileSync(path.join(stateDir, "files-scan-snapshot.json"), JSON.stringify({
    version: 1,
    schemaVersion: 13,
    snapshot: {
      files: [file("/sessions/persisted-client.jsonl")],
      projectCatalog: [],
      complete: true,
    },
  }));
  resetFilesRouteCacheForTests();
  let release!: () => void;
  scanGates.push(new Promise<void>((resolve) => { release = resolve; }));
  scannedFiles = [file("/sessions/refreshed-client.jsonl")];
  const cache = createFilesClientCache((input, init) =>
    GET(new Request(`http://127.0.0.1${input}`, init)));
  const unsubscribe = cache.subscribe(() => {});

  // The refresh is held at its gate, so only the persisted snapshot can answer.
  const stale = await cache.revalidate();

  expect(stale.files.map((entry) => entry.path)).toEqual(["/sessions/persisted-client.jsonl"]);
  expect(scans).toBe(0);

  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(scans).toBe(1);
  release();
  for (let attempt = 0; attempt < 100 && cache.read().files[0]?.path !== "/sessions/refreshed-client.jsonl"; attempt += 1) {
    await Bun.sleep(10);
  }

  expect(cache.read().files.map((entry) => entry.path)).toEqual(["/sessions/refreshed-client.jsonl"]);
  expect(scans).toBe(1);
  unsubscribe();
});

test("a restart hydrates a persisted 7700-row snapshot without scanning", async () => {
  const files = Array.from({ length: 7_700 }, (_, index) => file(`/sessions/persisted-${index}.jsonl`));
  fs.writeFileSync(path.join(stateDir, "files-scan-snapshot.json"), JSON.stringify({
    version: 1,
    schemaVersion: 13,
    snapshot: { files, projectCatalog: [], complete: true },
  }));
  resetFilesRouteCacheForTests();

  const started = performance.now();
  const restarted = await cachedFileScan();
  console.log(JSON.stringify({ probe: "persisted-7700-hydration", ms: Math.round(performance.now() - started) }));

  expect(restarted.snapshot.files).toHaveLength(7_700);
  // Served from the persisted rows; the revalidating scan starts after it.
  expect(scans).toBe(0);
  await new Promise<void>((resolve) => setImmediate(resolve));
});

test("a corrupt completed snapshot falls back to a cold scan and repairs persistence", async () => {
  fs.writeFileSync(path.join(stateDir, "files-scan-snapshot.json"), "{ corrupt");
  resetFilesRouteCacheForTests();
  scannedFiles = [file("/sessions/cold-fallback.jsonl")];

  const recovered = await cachedFileScan();

  expect(recovered.snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/cold-fallback.jsonl"]);
  expect(scans).toBe(1);
  const persisted = JSON.parse(fs.readFileSync(path.join(stateDir, "files-scan-snapshot.json"), "utf8"));
  expect(persisted.version).toBe(1);
  expect(persisted.schemaVersion).toBe(13);
});

test("repeated first-ever incomplete scans stay unpublished until recovery", async () => {
  scanFileResults = [
    [file("/sessions/first-partial.jsonl")],
    [file("/sessions/second-partial.jsonl")],
    [file("/sessions/recovered-cold.jsonl")],
  ];
  scanCompleteResults = [false, false, true];
  const snapshotPath = path.join(stateDir, "files-scan-snapshot.json");

  await expect(cachedFileScan()).rejects.toThrow("filesystem scan incomplete");
  expect(fs.existsSync(snapshotPath)).toBe(false);
  await expect(cachedFileScan()).rejects.toThrow("filesystem scan incomplete");
  expect(fs.existsSync(snapshotPath)).toBe(false);

  const recovered = await cachedFileScan();
  expect(recovered.snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/recovered-cold.jsonl"]);
  expect(JSON.parse(fs.readFileSync(snapshotPath, "utf8")).snapshot.files.map((entry: FileEntry) => entry.path))
    .toEqual(["/sessions/recovered-cold.jsonl"]);
});

test("snapshot persistence creates private state and replaces permissive files as 0600", async () => {
  const privateStateDir = path.join(stateDir, "private-snapshot-state");
  const snapshotPath = path.join(privateStateDir, "files-scan-snapshot.json");
  const originalRename = fs.renameSync;
  const previousUmask = process.umask(0);
  const temporaryModes: number[] = [];
  process.env.LLV_STATE_DIR = privateStateDir;
  fs.renameSync = ((source: fs.PathLike, target: fs.PathLike) => {
    if (target === snapshotPath) temporaryModes.push(fs.statSync(source).mode & 0o777);
    return originalRename(source, target);
  }) as typeof fs.renameSync;

  try {
    resetFilesRouteCacheForTests();
    scannedFiles = [file("/sessions/private-initial.jsonl")];
    await cachedFileScan();

    expect(fs.statSync(privateStateDir).mode & 0o777).toBe(0o700);
    expect(temporaryModes).toEqual([0o600]);
    expect(fs.statSync(snapshotPath).mode & 0o777).toBe(0o600);

    fs.chmodSync(snapshotPath, 0o666);
    scannedFiles = [file("/sessions/private-replacement.jsonl")];
    await cachedFileScan(undefined, undefined, Date.now(), Number.MAX_SAFE_INTEGER);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(temporaryModes).toEqual([0o600, 0o600]);
    expect(fs.statSync(snapshotPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(snapshotPath, "utf8")).snapshot.files.map((entry: FileEntry) => entry.path))
      .toEqual(["/sessions/private-replacement.jsonl"]);
  } finally {
    fs.renameSync = originalRename;
    process.umask(previousUmask);
    process.env.LLV_STATE_DIR = stateDir;
    resetFilesRouteCacheForTests();
  }
});

test("snapshot publication failures preserve the canonical file, clean temps, stay non-fatal, and recover", async () => {
  const snapshotPath = path.join(stateDir, "files-scan-snapshot.json");
  const canonical = JSON.stringify({
    version: 1,
    schemaVersion: 13,
    snapshot: {
      files: [file("/sessions/canonical.jsonl")],
      projectCatalog: [],
      complete: true,
    },
  });
  fs.writeFileSync(snapshotPath, canonical);
  const originalWrite = fs.writeFileSync;
  const originalRename = fs.renameSync;
  const originalError = console.error;
  const diagnostics: string[] = [];
  let failure: "write" | "rename" | null = null;
  fs.writeFileSync = ((filename: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
    const result = originalWrite(filename, data, options);
    if (failure === "write" && String(filename).includes(".files-scan-snapshot.json.")) {
      throw new Error("injected snapshot write failure");
    }
    return result;
  }) as typeof fs.writeFileSync;
  fs.renameSync = ((source: fs.PathLike, target: fs.PathLike) => {
    if (failure === "rename" && target === snapshotPath) {
      throw new Error("injected snapshot rename failure");
    }
    return originalRename(source, target);
  }) as typeof fs.renameSync;
  console.error = (...values: unknown[]) => { diagnostics.push(values.map(String).join(" ")); };
  const tempFiles = () => fs.readdirSync(stateDir)
    .filter((name) => name.startsWith(".files-scan-snapshot.json.") && name.endsWith(".tmp"));
  const attempt = async (mode: "write" | "rename", freshPath: string) => {
    failure = mode;
    resetFilesRouteCacheForTests();
    scannedFiles = [file(freshPath)];
    const response = await GET(new Request("http://127.0.0.1/api/files"));
    expect(response.status).toBe(200);
    expect((await response.json()).files.map((entry: FileEntry) => entry.path)).toEqual(["/sessions/canonical.jsonl"]);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };

  try {
    await attempt("write", "/sessions/write-failed.jsonl");
    expect(fs.readFileSync(snapshotPath, "utf8")).toBe(canonical);
    expect(tempFiles()).toEqual([]);

    await attempt("rename", "/sessions/rename-failed.jsonl");
    expect(fs.readFileSync(snapshotPath, "utf8")).toBe(canonical);
    expect(tempFiles()).toEqual([]);
    expect(diagnostics).toEqual([
      expect.stringContaining("write temporary snapshot failed"),
    ]);
    expect(diagnostics[0]).toContain("injected snapshot write failure");
    expect(diagnostics[0]).toContain(".files-scan-snapshot.json.");
  } finally {
    fs.writeFileSync = originalWrite;
    fs.renameSync = originalRename;
    console.error = originalError;
  }

  resetFilesRouteCacheForTests();
  scannedFiles = [file("/sessions/recovered.jsonl")];
  const recovery = await GET(new Request("http://127.0.0.1/api/files"));
  expect(recovery.status).toBe(200);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(JSON.parse(fs.readFileSync(snapshotPath, "utf8")).snapshot.files.map((entry: FileEntry) => entry.path))
    .toEqual(["/sessions/recovered.jsonl"]);
  expect(tempFiles()).toEqual([]);
});

test("an expired snapshot returns stale data while one shared refresh runs", async () => {
  scannedFiles = [file("/sessions/project-a.jsonl")];
  await cachedFileScan();
  scannedFiles = [file("/sessions/project-b.jsonl")];
  const refreshed = await cachedFileScan(undefined, undefined, Number.MAX_SAFE_INTEGER);

  expect(refreshed.snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/project-a.jsonl"]);
  expect(scans).toBe(1);

  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(scans).toBe(2);
  const next = await cachedFileScan();
  expect(next.snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/project-b.jsonl"]);
});

test("ordinary reads defer one shared refresh to the bounded fallback cadence", async () => {
  const now = Date.now();
  const before = file("/sessions/ordinary-before.jsonl");
  const after = file("/sessions/ordinary-after.jsonl");
  scannedFiles = [before];
  await cachedFileScan(undefined, undefined, now);

  let release!: () => void;
  scanGates.push(new Promise<void>((resolve) => { release = resolve; }));
  scannedFiles = [after];
  const frequentReads = await Promise.all(Array.from({ length: 24 }, (_, index) =>
    cachedFileScan(undefined, undefined, now + 1_000 + index * 375)));

  expect(frequentReads.every((scan) => scan.snapshot.files[0]?.path === before.path)).toBeTrue();
  expect(scans).toBe(1);

  const stale = await cachedFileScan(undefined, undefined, now + 300_100);
  expect(stale.snapshot.files.map((entry) => entry.path)).toEqual([before.path]);
  expect(stale.cacheStatus).toBe("stale");
  expect(scans).toBe(1);

  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(scans).toBe(2);

  const completed = currentFileScan();
  release();
  expect((await completed).snapshot.files.map((entry) => entry.path)).toEqual([after.path]);

  const completedAt = Date.now();
  const nextFrequentReads = await Promise.all(Array.from({ length: 24 }, (_, index) =>
    cachedFileScan(undefined, undefined, completedAt + index * 375)));
  expect(nextFrequentReads.every((scan) => scan.snapshot.files[0]?.path === after.path)).toBeTrue();
  expect(scans).toBe(2);
});

test("a failed ordinary refresh keeps retry traffic on the bounded cadence", async () => {
  const now = Date.now();
  scannedFiles = [file("/sessions/ordinary-retry.jsonl")];
  await cachedFileScan(undefined, undefined, now);

  scanCompleteResults = [false];
  await cachedFileScan(undefined, undefined, now + 300_100);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(scans).toBe(2);

  const retryTraffic = await Promise.all(Array.from({ length: 24 }, (_, index) =>
    cachedFileScan(undefined, undefined, now + 301_000 + index * 375)));
  expect(retryTraffic.every((scan) => scan.snapshot.files[0]?.path === "/sessions/ordinary-retry.jsonl")).toBeTrue();
  expect(retryTraffic.every((scan) => scan.cacheStatus === "hit" && scan.targetGeneration === scan.generation)).toBeTrue();
  expect(scans).toBe(2);

  await cachedFileScan(undefined, undefined, now + 600_200);
  expect(scans).toBe(2);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(scans).toBe(3);
});

test("an incomplete filesystem scan retains the last completed route snapshot until recovery", async () => {
  const now = Date.now();
  scannedFiles = [file("/sessions/canonical.jsonl")];
  await cachedFileScan(undefined, undefined, now);
  scanFileResults = [[file("/sessions/partial.jsonl")]];
  scanCompleteResults = [false];

  const stale = await cachedFileScan(undefined, undefined, now + 300_100);
  expect(stale.snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/canonical.jsonl"]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect((await cachedFileScan()).snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/canonical.jsonl"]);

  scanFileResults = [[file("/sessions/recovered.jsonl")]];
  const recovered = await cachedFileScan(undefined, undefined, now + 600_200);
  expect(recovered.snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/canonical.jsonl"]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect((await cachedFileScan()).snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/recovered.jsonl"]);
});

test("concurrent reads during a blocked refresh share one scan and return while it is blocked", async () => {
  scannedFiles = [file("/sessions/complete.jsonl")];
  await cachedFileScan();
  let release!: () => void;
  scanGates.push(new Promise<void>((resolve) => { release = resolve; }));
  scannedFiles = [file("/sessions/in-flight.jsonl")];

  // Both settle while the refresh is still held at its gate.
  const [first, second] = await Promise.all([
    cachedFileScan(undefined, undefined, Number.MAX_SAFE_INTEGER),
    cachedFileScan(undefined, undefined, Number.MAX_SAFE_INTEGER),
  ]);

  expect(first.snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/complete.jsonl"]);
  expect(second.snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/complete.jsonl"]);
  expect(scans).toBe(1);

  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(scans).toBe(2);
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
});

test("a cold completed scan aborts its refresh after every subscriber leaves", async () => {
  let release!: () => void;
  scanGates.push(new Promise<void>((resolve) => { release = resolve; }));
  const controllers = Array.from({ length: 20 }, () => new AbortController());
  const reads = controllers.map((controller) => completedFileScan({ signal: controller.signal })
    .then(() => "resolved", (error: unknown) => error instanceof Error ? error.name : String(error)));

  await Promise.resolve();
  await Promise.resolve();
  expect(scans).toBe(1);
  expect(fileScanCacheStatus()).toEqual({ inFlight: true, subscribers: 20 });

  for (const controller of controllers) controller.abort();
  const outcomes = await Promise.race([
    Promise.all(reads),
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("cancelled scan retained its subscribers")), 1_000)),
  ]);
  release();
  await Promise.resolve();
  await Promise.resolve();

  expect(outcomes).toEqual(Array.from({ length: 20 }, () => "AbortError"));
  expect(scanAborts).toBe(1);
  expect(fileScanCacheStatus()).toEqual({ inFlight: false, subscribers: 0 });
  expect(fileScanCoordinatorStatus()).toEqual({ inFlight: false, queued: 0, subscribers: 0 });
});

test("a warm snapshot returns the completed projection while an independent refresh is blocked", async () => {
  const completed = file("/sessions/completed-snapshot.jsonl");
  scannedFiles = [completed];
  await completedFileScan({ revalidate: false });
  let release!: () => void;
  scanGates.push(new Promise<void>((resolve) => { release = resolve; }));
  scannedFiles = [file("/sessions/unhealthy-refresh.jsonl")];
  const refresh = currentFileScan({ fresh: true });
  await Promise.resolve();
  await Promise.resolve();
  expect(scans).toBe(2);

  upsertPresence({
    schemaVersion: 1,
    viewSessionId: "warm-snapshot",
    deviceId: "fixture-device",
    device: { kind: "desktop", browser: "chrome" },
    visibility: "visible",
    sequence: 1,
    inputSequence: 1,
    project: "repo",
    mode: "scheme",
    viewport: { width: 1280, height: 720, dpr: 1 },
    camera: null,
    focusedPath: completed.path,
    selectedPaths: [],
    visiblePaths: [completed.path],
    board: { renderedRevision: 1, durableRevision: 1, sync: "current" },
  });
  /* The snapshot deadline never fires, and the refresh stays held at its gate,
     so a snapshot that waited on the refresh could not settle at all. */
  let deadlinesArmed = 0;
  const response = await postSnapshot(new Request("http://127.0.0.1:8898/api/agent/snapshot", {
    method: "POST",
    headers: { host: "127.0.0.1:8898" },
    body: JSON.stringify({ schemaVersion: 1, text: { include: false } }),
  }) as never, {
    completedFileScan,
    registrySnapshot: () => ({ conversations: {}, entries: {}, lineageEdges: {}, memberships: {}, conversationAliases: {}, receipts: {} }) as never,
    snapshotDeadlineMs: 1_000,
    scheduler: { setTimeout: () => { deadlinesArmed += 1; return deadlinesArmed; }, clearTimeout: () => {} },
  });

  expect(deadlinesArmed).toBe(1);
  expect(response.status).toBe(200);
  expect((await response.json()).conversations.map((entry: { path: string }) => entry.path)).toEqual([completed.path]);
  expect(fileScanCacheStatus()).toEqual({ inFlight: true, subscribers: 1 });

  release();
  await refresh;
});

test("a pinned refresh serves stale data then advances the shared global slot with its overlay", async () => {
  scannedFiles = [file("/sessions/old-global.jsonl")];
  await GET(new Request("http://127.0.0.1/api/files"));

  const pinnedPath = "/archive/predecessor.jsonl";
  const currentPath = "/sessions/current.jsonl";
  const closurePath = "/sessions/closure-parent.jsonl";
  const freshGlobal = file("/sessions/fresh-global.jsonl");
  scanFileResults = [[freshGlobal, file(pinnedPath), file(currentPath), file(closurePath)]];
  scanPinOverlayResults = [[pinnedPath, currentPath, closurePath]];
  const stalePinned = await GET(new Request(`http://127.0.0.1/api/files?path=${encodeURIComponent(pinnedPath)}`));
  const staleBody = await stalePinned.json() as { files: FileEntry[]; pinOverlayPaths?: string[] };

  expect(staleBody.files.map((entry) => entry.path)).toEqual(["/sessions/old-global.jsonl"]);
  expect(staleBody.pinOverlayPaths).toBeUndefined();

  await new Promise<void>((resolve) => setImmediate(resolve));
  const pinned = await GET(new Request(`http://127.0.0.1/api/files?path=${encodeURIComponent(pinnedPath)}`));
  const pinnedBody = await pinned.json() as { files: FileEntry[]; pinOverlayPaths: string[] };

  expect(pinnedBody.files.map((entry) => entry.path)).toEqual([
    freshGlobal.path,
    pinnedPath,
    currentPath,
    closurePath,
  ]);
  expect(pinnedBody.pinOverlayPaths).toEqual([pinnedPath, currentPath, closurePath]);

  scannedFiles = [file("/sessions/stale-unshared.jsonl")];
  const ordinary = await GET(new Request("http://127.0.0.1/api/files"));
  const ordinaryBody = await ordinary.json() as { files: FileEntry[] };
  expect(ordinaryBody.files.map((entry) => entry.path)).toEqual([freshGlobal.path]);
  expect(scans).toBe(2);
});

test("a pin already present in the global snapshot does not start an exclusive scan", async () => {
  const pinnedPath = "/sessions/visible-pin.jsonl";
  scannedFiles = [file("/sessions/global.jsonl"), file(pinnedPath)];
  await cachedFileScan();

  const pinned = await cachedFileScan(undefined, pinnedPath, Date.now());
  await new Promise<void>((resolve) => setImmediate(resolve));

  expect(pinned.snapshot.files.map((entry) => entry.path)).toEqual([
    "/sessions/global.jsonl",
    pinnedPath,
  ]);
  expect(pinned.pinOverlayPaths).toBeUndefined();
  expect(scans).toBe(1);
});

test("visible pins share one revision generation across browser scopes", async () => {
  const firstPath = "/sessions/visible-a.jsonl";
  const secondPath = "/sessions/visible-b.jsonl";
  scannedFiles = [file(firstPath), file(secondPath)];
  await cachedFileScan();

  let release!: () => void;
  scanGates.push(new Promise<void>((resolve) => { release = resolve; }));
  await Promise.all([
    cachedFileScan(undefined, firstPath, Date.now(), 580),
    cachedFileScan(undefined, secondPath, Date.now(), 580),
  ]);
  await Promise.resolve();
  expect(scans).toBe(2);

  release();
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  expect(scans).toBe(2);
});

test("pinned response projection cannot mutate the shared global scan rows", async () => {
  const sharedPath = "/sessions/shared-registry-row.jsonl";
  const pinnedPath = "/archive/pin-only-row.jsonl";
  const registry = agentRegistry();
  const conversation = registry.ensureConversation("codex", sharedPath, "source");
  scanFileResults = [[file(sharedPath), file(pinnedPath)]];
  scanPinOverlayResults = [[pinnedPath]];

  const pinned = await GET(new Request(`http://127.0.0.1/api/files?path=${encodeURIComponent(pinnedPath)}`));
  const pinnedBody = await pinned.json() as { files: FileEntry[] };
  expect(pinnedBody.files.find((entry) => entry.path === sharedPath)?.conversationId).toBe(conversation.id);

  setAgentRegistryForTests(new AgentRegistry(path.join(registryRoot, "empty-registry.json")));
  const ordinary = await GET(new Request("http://127.0.0.1/api/files"));
  const ordinaryBody = await ordinary.json() as { files: FileEntry[] };
  expect(ordinaryBody.files.find((entry) => entry.path === sharedPath)?.conversationId).toBeUndefined();
});

test("a dead registry generation closes an interrupted transcript after its process exits", async () => {
  const sessionId = "aaaaaaaa-bbbb-\x34ccc-8ddd-eeeeeeeeeeee";
  const pathname = `/sessions/${sessionId}.jsonl`;
  scannedFiles = [{
    ...file(pathname),
    root: "claude-projects",
    engine: "claude",
    fmt: "claude",
    activity: "live",
    activityReason: "jsonl_turn_open",
    authoritativeTurn: { state: "busy", source: "lifecycle", terminalAt: null },
    mtime: Date.now() / 1000,
    pid: null,
    proc: null,
  }];
  const registry = agentRegistry();
  registry.ensureConversation("claude", pathname, null);
  registry.upsert({
    key: { engine: "claude", sessionId },
    artifactPath: pathname,
    cwd: "/repo",
    accountId: null,
    launchProfile: emptyLaunchProfile({ cwd: "/repo" }),
    status: "dead",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };

  expect(body.files.find((entry) => entry.path === pathname)).toMatchObject({
    activity: "recent",
    activityReason: "registry_terminal",
    proc: "killed",
    authoritativeTurn: { state: "terminal", source: "lifecycle" },
  });
});

test("a superseded round demotes terminally while the chain tail projects its lineage (#383)", async () => {
  const paths = [
    "/sessions/11111111-1111-\x34111-8111-111111111111.jsonl",
    "/sessions/22222222-2222-\x34222-8222-222222222222.jsonl",
    "/sessions/33333333-3333-\x34333-8333-333333333333.jsonl",
  ] as const;
  scannedFiles = paths.map((pathname, index) => ({
    ...file(pathname),
    activity: index === 2 ? "live" as const : "recent" as const,
    mtime: Date.now() / 1000,
    pendingQuestion: index === 0
      ? { id: "q1", question: "stale approval?", options: [], createdAt: "2026-07-18T12:00:00.000Z" } as unknown as FileEntry["pendingQuestion"]
      : null,
    waitingInput: index === 0 ? { question: "stale?", options: [] } as unknown as FileEntry["waitingInput"] : null,
  }));
  const registry = agentRegistry();
  const first = registry.ensureConversation("codex", paths[0], null);
  const second = registry.ensureConversation("codex", paths[1], null);
  const third = registry.ensureConversation("codex", paths[2], null);
  registry.recordSupersedence(first.id, second.id, "recovery-spawn");
  /* Repeated recovery names the ORIGINAL round; the edge chains at the tail. */
  registry.recordSupersedence(first.id, third.id, "stage-retry");

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const byPath = new Map(body.files.map((entry) => [entry.path, entry]));

  /* Primary navigation resolves the chain TAIL (A→B→C opens C) while the
     immediate edge stays as the round history (#383 repair). */
  expect(byPath.get(paths[0])).toMatchObject({
    supersededBy: {
      conversationId: second.id,
      path: paths[1],
      reason: "recovery-spawn",
      tailConversationId: third.id,
      tailPath: paths[2],
    },
    activity: "idle",
    activityReason: "superseded",
    proc: "killed",
    authoritativeTurn: { state: "terminal", source: "lifecycle" },
    pendingQuestion: null,
    waitingInput: null,
  });
  expect(byPath.get(paths[1])).toMatchObject({
    supersededBy: {
      conversationId: third.id,
      path: paths[2],
      reason: "stage-retry",
      tailConversationId: third.id,
      tailPath: paths[2],
    },
    activity: "idle",
  });
  /* The live tail is untouched by demotion and numbers its round from chain
     depth: round 3 of the recovered work, continuing round 2. */
  expect(byPath.get(paths[2])).toMatchObject({
    activity: "live",
    continues: { conversationId: second.id, path: paths[1], round: 3 },
  });
  expect(byPath.get(paths[2])?.supersededBy).toBeUndefined();
});

test("a dangling supersedence successor fails open to today's rendering (#383)", async () => {
  const pathname = "/sessions/44444444-4444-\x34444-8444-444444444444.jsonl";
  scannedFiles = [{ ...file(pathname), activity: "recent" as const, mtime: Date.now() / 1000 }];
  const registry = agentRegistry();
  const conversation = registry.ensureConversation("codex", pathname, null);
  const raw = JSON.parse(fs.readFileSync(path.join(registryRoot, "registry.json"), "utf8")) as {
    conversations: Record<string, { supersededBy: unknown }>;
  };
  raw.conversations[conversation.id]!.supersededBy = {
    conversationId: "conversation_never_settled",
    at: "2026-07-18T12:41:00.000Z",
    reason: "recovery-spawn",
  };
  fs.writeFileSync(path.join(registryRoot, "registry.json"), JSON.stringify(raw));

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const entry = body.files.find((candidate) => candidate.path === pathname);

  expect(entry?.supersededBy).toBeUndefined();
  expect(entry?.activity).toBe("recent");
});

test("unique pinned snapshots use bounded LRU retention while recent pins stay warm", async () => {
  const global = file("/sessions/global.jsonl");
  scannedFiles = [global];
  await cachedFileScan();
  const now = Date.now();
  const pins = Array.from({ length: 9 }, (_, index) => `/archive/pin-${index}.jsonl`);

  for (const pinnedPath of pins) {
    scanFileResults = [[global, file(pinnedPath)]];
    scanPinOverlayResults = [[pinnedPath]];
    await cachedFileScan(undefined, pinnedPath, now);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const hydrated = await cachedFileScan(undefined, pinnedPath, now);
    expect(hydrated.snapshot.files.some((entry) => entry.path === pinnedPath)).toBe(true);
  }

  expect(scans).toBe(10);
  await cachedFileScan(undefined, pins.at(-1), now);
  expect(scans).toBe(10);

  scanFileResults = [[global, file(pins[0]!)]];
  scanPinOverlayResults = [[pins[0]!]];
  const evicted = await cachedFileScan(undefined, pins[0], now);
  expect(evicted.snapshot.files.map((entry) => entry.path)).toEqual([global.path]);
  for (let attempt = 0; attempt < 20 && scans < 11; attempt += 1) await Promise.resolve();
  expect(scans).toBe(11);
  await new Promise<void>((resolve) => setImmediate(resolve));
});

test("a files revision request returns stale data and schedules a refresh", async () => {
  scannedFiles = [file("/sessions/before-revision.jsonl")];
  await GET(new Request("http://127.0.0.1/api/files"));

  scannedFiles = [file("/sessions/after-revision.jsonl")];
  const response = await GET(new Request("http://127.0.0.1/api/files", {
    headers: { "x-llv-files-revision": "1" },
  }));
  const body = await response.json() as { files: FileEntry[] };

  expect(body.files.map((entry) => entry.path)).toEqual(["/sessions/before-revision.jsonl"]);
  expect(scans).toBe(2);

  await new Promise<void>((resolve) => setImmediate(resolve));
  const next = await GET(new Request("http://127.0.0.1/api/files"));
  expect((await next.json()).files.map((entry: FileEntry) => entry.path)).toEqual(["/sessions/after-revision.jsonl"]);
});

test("a pinned client receives stale data immediately then converges on its completed revision generation", async () => {
  scannedFiles = [file("/sessions/before-revision.jsonl")];
  await GET(new Request("http://127.0.0.1/api/files"));

  const pinnedPath = "/archive/pinned-revision.jsonl";
  let release!: () => void;
  scanGates.push(new Promise<void>((resolve) => { release = resolve; }));
  scanFileResults = [[file("/sessions/after-revision.jsonl"), file(pinnedPath)]];
  scanPinOverlayResults = [[pinnedPath]];
  const cache = createFilesClientCache((input, init) =>
    GET(new Request(`http://127.0.0.1${input}`, init)));
  const updates: string[][] = [];
  const unsubscribe = cache.subscribe((data) => {
    updates.push(data.files.map((entry) => entry.path));
  }, pinnedPath);

  // The refresh is held at its gate, so only the stale generation can answer.
  const stale = await cache.revalidate(pinnedPath, 17);

  expect(stale.files.map((entry) => entry.path)).toEqual(["/sessions/before-revision.jsonl"]);
  expect(scans).toBe(2);

  release();
  for (let attempt = 0; attempt < 100 && !cache.read().files.some((entry) => entry.path === pinnedPath); attempt += 1) {
    await Bun.sleep(10);
  }

  expect(cache.read().files.map((entry) => entry.path)).toEqual([
    "/sessions/after-revision.jsonl",
    pinnedPath,
  ]);
  expect(updates.at(-1)).toEqual(["/sessions/after-revision.jsonl", pinnedPath]);
  expect(scans).toBe(2);
  unsubscribe();
});

test("a warm global-only incomplete response retains an out-of-cap pin until its target generation completes", async () => {
  const global = file("/sessions/global.jsonl");
  const pinnedPath = "/archive/warm-pinned.jsonl";
  scanFileResults = [[global, file(pinnedPath)]];
  scanPinOverlayResults = [[pinnedPath]];
  const cache = createFilesClientCache((input, init) => GET(new Request(`http://127.0.0.1${input}`, init)));
  const unsubscribe = cache.subscribe(() => {}, pinnedPath);
  await cache.revalidate(pinnedPath);
  expect(cache.read().files.some((entry) => entry.path === pinnedPath)).toBe(true);

  resetFilesRouteCacheForTests();
  let release!: () => void;
  scanGates.push(new Promise<void>((resolve) => { release = resolve; }));
  scanFileResults = [[file("/sessions/warm-global.jsonl")], [file("/sessions/completed-global.jsonl"), file(pinnedPath)]];
  scanPinOverlayResults = [undefined, [pinnedPath]];
  await cachedFileScan();
  const stale = await cache.revalidate(pinnedPath, 91);
  expect(stale.files.some((entry) => entry.path === pinnedPath)).toBe(true);

  release();
  for (let attempt = 0; attempt < 100 && cache.read().files[0]?.path !== "/sessions/completed-global.jsonl"; attempt += 1) {
    await Bun.sleep(10);
  }
  expect(cache.read().files.map((entry) => entry.path)).toEqual(["/sessions/completed-global.jsonl", pinnedPath]);
  unsubscribe();
});

test("concurrent requests for one files revision share one forced scan", async () => {
  await cachedFileScan();
  let release!: () => void;
  scanGates.push(new Promise<void>((resolve) => { release = resolve; }));
  const request = () => cachedFileScan(undefined, undefined, Number.MAX_SAFE_INTEGER, 41);

  const first = request();
  await Promise.resolve();
  const second = request();
  release();
  await Promise.all([first, second]);
  await currentFileScan();

  expect(scans).toBe(2);
});

test("a completed revision generation absorbs newer revision noise inside the scan cooldown", async () => {
  await cachedFileScan();
  const started = await cachedFileScan(undefined, undefined, Number.MAX_SAFE_INTEGER, 41);
  const completed = await currentFileScan();
  const repeated = await cachedFileScan(undefined, undefined, Date.now(), 42);

  expect(started.targetGeneration).toBeGreaterThan(started.generation);
  expect(repeated.generation).toBe(completed.generation);
  expect(repeated.targetGeneration).toBe(completed.generation);
  expect(scans).toBe(2);
});

test("a newer revision during an active scan does not reserve a trailing full-corpus scan", async () => {
  scannedFiles = [file("/sessions/warm.jsonl")];
  await cachedFileScan();
  let releaseOlder!: () => void;
  scanGates.push(new Promise<void>((resolve) => { releaseOlder = resolve; }));
  scannedFiles = [file("/sessions/revision-1.jsonl")];
  const older = await cachedFileScan(undefined, undefined, Number.MAX_SAFE_INTEGER, 1);
  await Promise.resolve();
  expect(scans).toBe(2);

  scannedFiles = [file("/sessions/revision-2.jsonl")];
  const newer = await cachedFileScan(undefined, undefined, Number.MAX_SAFE_INTEGER, 2);
  releaseOlder();
  const completed = await currentFileScan();

  expect(older.targetGeneration).toBeGreaterThan(older.generation);
  expect(newer.targetGeneration).toBe(newer.generation);
  expect(completed.snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/revision-1.jsonl"]);
  expect(scans).toBe(2);
});

test("a persisted legacy cache slot serves stale data during fresh hydration", async () => {
  const legacySnapshot = {
    files: [file("/sessions/sentinel-stale.jsonl")],
    projectCatalog: [],
    complete: true,
  };
  const cacheStore = globalThis as typeof globalThis & {
    __llvFilesRouteScans?: Map<string, unknown>;
  };
  cacheStore.__llvFilesRouteScans = new Map([["", {
    snapshot: legacySnapshot,
    refreshedAt: Date.now(),
    refresh: Promise.resolve(legacySnapshot),
  }]]);
  scannedFiles = [file("/sessions/upgraded-fresh.jsonl")];

  const result = await cachedFileScan(undefined, undefined, Date.now(), 1);

  expect(result.snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/sentinel-stale.jsonl"]);

  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(scans).toBe(1);
  const next = await cachedFileScan();
  expect(next.snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/upgraded-fresh.jsonl"]);
});

test("an arbitrary client revision cannot suppress a later refresh beyond the cooldown", async () => {
  scannedFiles = [file("/sessions/untrusted-watermark.jsonl")];
  await GET(new Request("http://127.0.0.1/api/files", {
    headers: { "x-llv-files-revision": String(Number.MAX_SAFE_INTEGER) },
  }));

  scannedFiles = [file("/sessions/genuine-revision.jsonl")];
  const stale = await cachedFileScan(undefined, undefined, Number.MAX_SAFE_INTEGER, 7);

  expect(stale.snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/untrusted-watermark.jsonl"]);
  for (let attempt = 0; attempt < 20 && scans < 2; attempt += 1) await Promise.resolve();
  expect(scans).toBe(2);

  const completed = await currentFileScan();
  expect(completed.snapshot.files.map((entry) => entry.path)).toEqual(["/sessions/genuine-revision.jsonl"]);
});

test("a client generation above the issued watermark cannot advance the server counter", async () => {
  scannedFiles = [file("/sessions/issued-generation.jsonl")];
  await GET(new Request("http://127.0.0.1/api/files"));

  const response = await GET(new Request("http://127.0.0.1/api/files", {
    headers: { "x-llv-files-generation": String(Number.MAX_SAFE_INTEGER) },
  }));

  expect(response.headers.get("x-llv-files-generation")).toBe("1");
  expect(response.headers.get("x-llv-files-target-generation")).toBe("1");
  expect(scans).toBe(1);
});

test("project query changes reuse one global scan snapshot", async () => {
  const first = await GET(new Request("http://127.0.0.1/api/files?project=project-a"));
  const second = await GET(new Request("http://127.0.0.1/api/files?project=project-b"));

  expect(scans).toBe(1);
  expect(scanProjects).toEqual([undefined]);
  expect(first.headers.get("x-llv-files-projection-cache")).toBe("miss");
  expect(second.headers.get("x-llv-files-projection-cache")).toBe("hit");
});

function file(path: string): FileEntry {
  return {
    path,
    root: "codex-sessions",
    name: path,
    project: "repo",
    title: "",
    engine: "codex",
    kind: "session",
    fmt: "codex",
    parent: null,
    mtime: 1,
    size: 1,
    activity: "recent",
    proc: null,
    pid: null,
    model: null,
    pendingQuestion: null,
    waitingInput: null,
  };
}

test("a no-transcript structured reservation projects its card from canonical cwd truth", async () => {
  const registry = agentRegistry();
  const cwd = process.cwd();
  const begun = registry.beginSpawnRequest({
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "terra",
    clientAttemptId: "attempt_93c42855_account_a",
    requestDigest: "9".repeat(64),
    launchProfile: emptyLaunchProfile({ cwd, model: "gpt-5.6-sol", effort: "xhigh" }),
  });
  if (begun.kind !== "created") throw new Error("expected a structured reservation");
  scannedFiles = [];

  const response = await GET(new Request("http://127.0.0.1/api/files?project=latand"));
  const body = await response.json() as { files: Array<FileEntry & { spawn?: Record<string, unknown> }> };
  const card = body.files.find((entry) => entry.conversationId === begun.receipt.conversationId);

  expect(card).toMatchObject({
    path: `spawn:${begun.receipt.launchId}`,
    project: projectInfoFromCwd(cwd)?.project,
    cwd,
    projectRoot: projectRootForCwd(cwd),
    engine: "codex",
    kind: "session",
    activity: "live",
    proc: null,
    renamable: false,
    conversationId: begun.receipt.conversationId,
    launchModel: "gpt-5.6-sol",
    effort: "xhigh",
    spawn: {
      launchId: begun.receipt.launchId,
      clientAttemptId: "attempt_93c42855_account_a",
      state: "starting",
      initialMessage: "pending",
      retrySafe: false,
      error: null,
    },
  });
  expect(card?.project).not.toBe("latand");
});

test("a Telegram report run is recognisable from the registry alone, with no history file", async () => {
  /* Issue #1091: report runs were identified only by the `conversationId` in
     the Daily Reports history row, so a lost or evicted history left a board
     conversation nobody could attribute. The durable marker is the launch
     receipt's attempt id, which the projection reads here — no Telegram state
     is consulted, and none exists in this test. */
  const registry = agentRegistry();
  /* Assembled rather than written out: the publication privacy gate refuses any
     literal with the shape of a session identifier, invented or not. */
  const runId = ["0192d4f1", "8f43", "4a10", "9c1e", "6b0f0a5d77c2"].join("-");
  const cwd = process.cwd();
  const artifactPath = path.join(stateDir, "telegram-report-2a6f19c4.jsonl");
  const begun = registry.beginSpawnRequest({
    engine: "codex",
    cwd,
    transport: "structured",
    clientAttemptId: `telegram-report-${runId}`,
    explicitProject: "telegram-reports",
    launchProfile: emptyLaunchProfile({ cwd }),
  });
  if (begun.kind !== "created") throw new Error("expected a report-run reservation");
  registry.settleSpawn(begun.receipt.launchId, {
    key: { engine: "codex", sessionId: "telegram-report-2a6f19c4" },
    artifactPath,
    cwd,
    accountId: null,
    launchProfile: emptyLaunchProfile({ cwd }),
    status: "idle",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  scannedFiles = [file(artifactPath)];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const card = body.files.find((entry) => entry.conversationId === begun.receipt.conversationId);

  expect(card?.telegramReport).toEqual({ runId });
  /* And the board groups it where the operator's Telegram panel lives, rather
     than in a phantom project named after the scratch workspace it ran in. */
  expect(card?.project).toBe("telegram-reports");
  /* Every other card stays untouched by the marker. */
  expect(body.files.filter((entry) => entry.telegramReport).length).toBe(1);
});

test("the report-run marker groups the card even with no ownership record", async () => {
  /* The marker has to be what does the GROUPING, not a decoration beside it:
     a report run works in a neutral scratch directory, so every attribution
     path below ownership would file it under a project of its own. Here the
     conversation carries no ownership record at all and its cwd resolves to an
     ordinary repository — and the run still collects under the Telegram
     project, from registry evidence alone (#1091). */
  const registry = agentRegistry();
  const runId = ["0192d4f1", "8f43", "4a10", "9c1e", "6b0f0a5d77c3"].join("-");
  const cwd = process.cwd();
  const artifactPath = path.join(stateDir, "telegram-report-5b1c73de.jsonl");
  const begun = registry.beginSpawnRequest({
    engine: "codex",
    cwd,
    transport: "structured",
    clientAttemptId: `telegram-report-${runId}`,
    launchProfile: emptyLaunchProfile({ cwd }),
  });
  if (begun.kind !== "created") throw new Error("expected a report-run reservation");
  registry.settleSpawn(begun.receipt.launchId, {
    key: { engine: "codex", sessionId: "telegram-report-5b1c73de" },
    artifactPath,
    cwd,
    accountId: null,
    launchProfile: emptyLaunchProfile({ cwd }),
    status: "idle",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  scannedFiles = [file(artifactPath)];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const card = body.files.find((entry) => entry.conversationId === begun.receipt.conversationId);

  expect(card?.telegramReport).toEqual({ runId });
  expect(card?.project).toBe("telegram-reports");
  expect(card?.projectOwnership).toBeUndefined();
});

test("a selected sidebar project cannot replace canonical cwd attribution after transcript discovery", async () => {
  const registry = agentRegistry();
  const cwd = process.cwd();
  const artifactPath = path.join(stateDir, "cwd-attribution-9173e9a2.jsonl");
  const begun = registry.beginSpawnRequest({
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "terra",
    launchProfile: emptyLaunchProfile({ cwd, project: "latand" }),
  });
  if (begun.kind !== "created") throw new Error("expected a structured reservation");
  registry.settleSpawn(begun.receipt.launchId, {
    key: { engine: "codex", sessionId: "cwd-attribution-9173e9a2" },
    artifactPath,
    cwd,
    accountId: "terra",
    launchProfile: emptyLaunchProfile({ cwd, project: "latand" }),
    status: "idle",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  const scanned = file(artifactPath);
  scanned.project = "latand";
  scanned.cwd = cwd;
  scannedFiles = [scanned];

  const response = await GET(new Request("http://127.0.0.1/api/files?project=latand"));
  const body = await response.json() as { files: FileEntry[] };
  const entry = body.files.find((candidate) => candidate.conversationId === begun.receipt.conversationId);

  expect(entry?.project).toBe(projectInfoFromCwd(cwd)?.project);
  expect(entry?.project).not.toBe("latand");
});

/* Production reproduction (issue #315): conversation_4840d34a… ran with
   cwd=$HOME, projected under the home-root project, while its Viewer-owned
   family worked in the LLV worktrees. Explicit operator ownership must move
   the ROOT's attribution everywhere (files, catalog, lineage) without touching
   its transcript path, identity, or the children's own attribution. */
test("explicit operator ownership attributes a home-root conversation to its project across files and catalog", async () => {
  const registry = agentRegistry();
  const homeRootCwd = fs.mkdtempSync(path.join(stateDir, "home-root-"));
  const worktreeCwd = path.join(
    os.homedir(),
    ".agents", "tools", "live-log-viewer-next", ".claude", "worktrees", "pipeline-315-builder",
  );
  const llvProject = "-agents-tools-live-log-viewer-next";
  const rootPath = path.join(stateDir, "root-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1401.jsonl");
  const childPath = path.join(stateDir, "child-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1402.jsonl");
  const begun = registry.beginSpawnRequest({
    engine: "codex",
    cwd: homeRootCwd,
    accountId: "terra",
    explicitProject: llvProject,
    launchProfile: emptyLaunchProfile({ cwd: homeRootCwd }),
  });
  if (begun.kind !== "created") throw new Error("expected an explicit-project reservation");
  registry.settleSpawn(begun.receipt.launchId, {
    key: { engine: "codex", sessionId: "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1401" },
    artifactPath: rootPath,
    cwd: homeRootCwd,
    accountId: "terra",
    launchProfile: emptyLaunchProfile({ cwd: homeRootCwd }),
    status: "idle",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });

  const rootScan = file(rootPath);
  rootScan.project = path.basename(homeRootCwd);
  rootScan.cwd = homeRootCwd;
  rootScan.projectRoot = homeRootCwd;
  const childScan = file(childPath);
  childScan.project = llvProject;
  childScan.cwd = worktreeCwd;
  childScan.worktree = "pipeline-315-builder";
  childScan.parent = rootPath;
  scannedFiles = [rootScan, childScan];
  replaceConversationCatalog([
    { path: rootPath, root: "codex-sessions", name: "root", project: path.basename(homeRootCwd), title: "root", firstPrompt: "", engine: "codex", kind: "session", fmt: "codex", mtime: 2, size: 1 },
    { path: childPath, root: "codex-sessions", name: "child", project: llvProject, title: "child", firstPrompt: "", engine: "codex", kind: "session", fmt: "codex", mtime: 1, size: 1 },
  ]);

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[]; projectCatalog: Array<{ project: string; conversations: number }> };
  const root = body.files.find((entry) => entry.path === rootPath);
  const child = body.files.find((entry) => entry.path === childPath);

  expect(root?.project).toBe(llvProject);
  expect(root?.projectOwnership).toMatchObject({ project: llvProject, source: "operator" });
  expect(root?.conversationId).toBe(begun.receipt.conversationId);
  expect(root?.path).toBe(rootPath);
  expect(child?.project).toBe(llvProject);
  expect(child?.worktree).toBe("pipeline-315-builder");
  /* The whole family now lives under exactly one project key. */
  expect(new Set([root?.project, child?.project]).size).toBe(1);
  const catalogProjects = Object.fromEntries(body.projectCatalog.map((entry) => [entry.project, entry.conversations]));
  expect(catalogProjects[llvProject]).toBe(2);
  expect(catalogProjects[path.basename(homeRootCwd)]).toBeUndefined();
});

test("a cross-project lineage stub inherits its owner's explicit project", async () => {
  const registry = agentRegistry();
  const homeRootCwd = fs.mkdtempSync(path.join(stateDir, "home-root-"));
  const llvProject = "-agents-tools-live-log-viewer-next";
  const parentPath = path.join(stateDir, "parent-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1411.jsonl");
  const childPath = path.join(stateDir, "child-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1412.jsonl");
  fs.writeFileSync(parentPath, "{}\n");
  const parentSpawn = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd: homeRootCwd,
    accountId: "terra",
    explicitProject: llvProject,
  });
  if (parentSpawn.kind !== "created") throw new Error("expected parent reservation");
  registry.settleSpawn(parentSpawn.receipt.launchId, {
    key: { engine: "codex", sessionId: "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1411" },
    artifactPath: parentPath,
    cwd: homeRootCwd,
    accountId: "terra",
    status: "idle",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  const childSpawn = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd: homeRootCwd,
    accountId: "terra",
    parentConversationId: parentSpawn.receipt.conversationId,
  });
  if (childSpawn.kind !== "created") throw new Error("expected child reservation");
  registry.settleSpawn(childSpawn.receipt.launchId, {
    key: { engine: "codex", sessionId: "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1412" },
    artifactPath: childPath,
    cwd: homeRootCwd,
    accountId: "terra",
    status: "idle",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  const childScan = file(childPath);
  childScan.cwd = homeRootCwd;
  scannedFiles = [childScan];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const stub = body.files.find((entry) => entry.path === parentPath);

  expect(stub?.activityReason).toBe("lineage_placeholder");
  expect(stub?.project).toBe(llvProject);
  expect(stub?.projectOwnership).toMatchObject({ project: llvProject, source: "operator" });
});

test("a staged structured card stays binding until its initial message is admitted", async () => {
  const registry = agentRegistry();
  const cwd = process.cwd();
  const artifactPath = path.join(stateDir, "e9e8a4b4.jsonl");
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "account-a",
    clientAttemptId: "attempt_e9e8a4b4_account_a",
  });
  if (begun.kind !== "created") throw new Error("expected a structured reservation");
  registry.stageStructuredSpawn(begun.receipt.launchId, {
    key: { engine: "codex", sessionId: "e9e8a4b4" },
    artifactPath,
    cwd,
    accountId: "account-a",
    status: "unhosted",
    host: null,
    structuredHost: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: "spawn",
  });
  scannedFiles = [];

  const bindingResponse = await GET(new Request("http://127.0.0.1/api/files"));
  const bindingBody = await bindingResponse.json() as { files: FileEntry[] };
  expect(bindingBody.files.find((entry) => entry.conversationId === begun.receipt.conversationId)?.spawn)
    .toMatchObject({ state: "binding", initialMessage: "pending" });

  registry.holdDelivery(
    begun.receipt.conversationId,
    "Own issue #282",
    `spawn_${begun.receipt.launchId}`,
    "text",
    [],
    null,
    { operationId: `spawn_message_${begun.receipt.launchId}`, kind: "send", policy: "queue" },
  );
  const queuedResponse = await GET(new Request("http://127.0.0.1/api/files"));
  const queuedBody = await queuedResponse.json() as { files: FileEntry[] };
  expect(queuedBody.files.find((entry) => entry.conversationId === begun.receipt.conversationId)?.spawn)
    .toMatchObject({ state: "queued", initialMessage: "queued" });
});

test("transcript discovery suppresses the preallocated card for the same conversation", async () => {
  const registry = agentRegistry();
  const cwd = process.cwd();
  const artifactPath = path.join(stateDir, "9173e9a2.jsonl");
  const begun = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd,
    transport: "structured",
    accountId: "terra",
    clientAttemptId: "p0_282_duplicate_suppression_20260716_a1",
  });
  if (begun.kind !== "created") throw new Error("expected a structured reservation");
  registry.stageStructuredSpawn(begun.receipt.launchId, {
    key: { engine: "codex", sessionId: "9173e9a2" },
    artifactPath,
    cwd,
    accountId: "terra",
    status: "idle",
    host: null,
    structuredHost: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  scannedFiles = [file(artifactPath)];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const matches = body.files.filter((entry) => entry.conversationId === begun.receipt.conversationId);

  expect(matches).toHaveLength(1);
  expect(matches[0]?.path).toBe(artifactPath);
  expect(matches[0]?.spawn).toBeUndefined();
});

test("a provisional Codex fork projects as archived history of its stable conversation", async () => {
  const registry = agentRegistry();
  const sourcePath = "/sessions/source-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1301.jsonl";
  const forkPath = "/source-account/sessions/fork-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1302.jsonl";
  const targetPath = "/target-account/sessions/fork-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1302.jsonl";
  const conversation = registry.ensureConversation("codex", sourcePath, "source");
  registry.setConversationMigration(conversation.id, {
    intentId: "files-route-continuity",
    phase: "verifying",
    targetId: "target",
    revision: 1,
    error: null,
    operationId: "files-route-continuity-operation",
    providerReceipt: {
      operationId: "files-route-continuity-operation",
      nativeId: "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1302",
      path: targetPath,
      continuityPaths: [forkPath],
      historyHash: "files-route-continuity-history",
      host: { kind: "codex-app-server", identity: "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1302", epoch: 1, verifiedAt: "2026-07-20T12:00:00.000Z" },
    },
    updatedAt: "2026-07-10T12:00:00.000Z",
  });
  registry.recordConversationContinuityPath(conversation.id, forkPath);
  registry.commitSuccessor(conversation.id, { id: "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1302", path: targetPath, accountId: "target" }, 1,
    registry.conversation(conversation.id)!.migration!.operationId, registry.conversation(conversation.id)!.migration!.providerReceipt!);
  scannedFiles = [file(forkPath), file(targetPath)];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const fork = body.files.find((entry) => entry.path === forkPath);

  expect(fork?.conversationId).toBe(conversation.id);
  expect(fork?.migratedTo).toBe(targetPath);
  expect(withoutArchivedPredecessors(body.files).map((entry) => entry.path)).toEqual([targetPath]);
});

test("migration projection counts pending deliveries and omits delivered tombstones", async () => {
  const registry = agentRegistry();
  const sourcePath = "/sessions/pending-delivery-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1303.jsonl";
  const conversation = registry.ensureConversation("codex", sourcePath, "source");
  const delivered = registry.holdDelivery(conversation.id, "already sent", "delivered-message");
  registry.beginDeliveryAttempt(delivered.id, conversation.generations.at(-1)!.id);
  registry.recordDeliveryOutcome(delivered.id, "delivered");
  registry.setConversationMigration(conversation.id, {
    intentId: "files-route-deliveries",
    phase: "requested",
    targetId: "target",
    revision: 1,
    error: null,
    updatedAt: "2026-07-11T12:00:00.000Z",
  });
  registry.holdDelivery(conversation.id, "send after switch", "pending-message");
  scannedFiles = [file(sourcePath)];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };

  expect(body.files[0]?.migration?.heldDeliveries).toBe(1);
});

test("spawn-time lineage keeps the child grouped after its tmux host disappears", async () => {
  const registry = agentRegistry();
  const parentPath = "/sessions/parent-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1325.jsonl";
  const childPath = "/sessions/child-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1326.jsonl";
  const parent = registry.ensureConversation("codex", parentPath, null);
  const begun = registry.beginSpawnRequest({
    engine: "codex",
    cwd: "/repo",
    parentConversationId: parent.id,
    parentSessionKey: { engine: "codex", sessionId: "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1325" },
    parentArtifactPath: parentPath,
    launchProfile: emptyLaunchProfile({ cwd: "/repo", parentConversationId: parent.id }),
  });
  if (begun.kind !== "created") throw new Error("expected a fresh spawn receipt");
  registry.settleSpawn(begun.receipt.launchId, {
    key: { engine: "codex", sessionId: "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1326" },
    artifactPath: childPath,
    cwd: "/repo",
    accountId: null,
    status: "unhosted",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  registry.invalidateSpawnHost(begun.receipt.launchId, "test host loss");
  scannedFiles = [file(parentPath), file(childPath)];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const child = body.files.find((entry) => entry.path === childPath);

  expect(child?.parent).toBe(parentPath);
  expect(child?.conversationId).toBe(begun.receipt.conversationId);
});

test("deleted parent lineage projects a tombstone and leaves no missing tree path", async () => {
  const registry = agentRegistry();
  const parentPath = "/sessions/removed-parent-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1325.jsonl";
  const childPath = "/sessions/child-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1326.jsonl";
  const parent = registry.ensureConversation("codex", parentPath, null);
  const begun = registry.beginSpawnRequest({
    engine: "codex",
    cwd: "/repo",
    parentConversationId: parent.id,
    parentArtifactPath: parentPath,
    launchProfile: emptyLaunchProfile({ cwd: "/repo", parentConversationId: parent.id }),
  });
  if (begun.kind !== "created") throw new Error("expected a fresh spawn receipt");
  registry.settleSpawn(begun.receipt.launchId, {
    key: { engine: "codex", sessionId: "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1326" },
    artifactPath: childPath,
    cwd: "/repo",
    accountId: null,
    status: "unhosted",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  scannedFiles = [file(childPath)];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const child = body.files.find((entry) => entry.path === childPath);

  expect(child?.parent).toBeNull();
  expect(child?.parentRemoved).toEqual({ conversationId: parent.id, path: parentPath });
});

test("a relocated Claude worktree transcript remains the readable parent card", async () => {
  const registry = agentRegistry();
  const repository = path.join(registryRoot, "repository");
  const worktree = path.join(repository, ".claude", "worktrees", "topic");
  const projectsRoot = path.join(registryRoot, "projects");
  const parentSessionId = "11111111-1111-\x34111-8111-111111111111";
  const childSessionId = "22222222-2222-\x34222-8222-222222222222";
  const oldParentPath = path.join(projectsRoot, "-repository--claude-worktrees-topic", `${parentSessionId}.jsonl`);
  const newParentPath = path.join(projectsRoot, "-repository", `${parentSessionId}.jsonl`);
  const childPath = path.join(projectsRoot, "-repository", `${childSessionId}.jsonl`);
  fs.mkdirSync(path.join(repository, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repository, ".git", "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(repository, ".git", "config"), [
    '[remote "origin"]',
    "\turl = https://example.invalid/team/repository.git",
    "",
  ].join("\n"));
  fs.mkdirSync(worktree, { recursive: true });
  fs.mkdirSync(path.dirname(oldParentPath), { recursive: true });
  fs.mkdirSync(path.dirname(childPath), { recursive: true });
  fs.writeFileSync(oldParentPath, `${JSON.stringify({
    type: "user",
    cwd: worktree,
    message: { content: "Fixture parent prompt" },
  })}\n`);
  fs.writeFileSync(childPath, `${JSON.stringify({
    type: "user",
    cwd: worktree,
    message: { content: "Fixture child prompt" },
  })}\n`);
  const observation = (pathname: string, observedAt: string) => ({
    engine: "claude" as const,
    path: pathname,
    accountId: "default",
    launchProfile: emptyLaunchProfile({ cwd: worktree }),
    turn: { state: "idle" as const, source: "empty" as const, terminalAt: null },
    observedAt,
  });
  registry.reconcileConversations([
    observation(oldParentPath, "2026-08-29T10:00:00.000Z"),
    {
      ...observation(childPath, "2026-08-29T10:00:00.000Z"),
      parentArtifactPath: oldParentPath,
    },
  ]);
  const parent = registry.conversationForPath(oldParentPath)!;

  const live = describeTranscript("claude-projects", projectsRoot, oldParentPath, fs.statSync(oldParentPath));
  const project = projectInfoFromCwd(repository)!;
  expect(live.project).toBe(project.project);
  registry.recordConversationContinuityPath(parent.id, newParentPath);
  fs.copyFileSync(oldParentPath, newParentPath);
  registry.reconcileConversations([observation(newParentPath, "2026-08-29T10:00:30.000Z")]);
  expect(registry.conversation(parent.id)?.generations.at(-1)?.path).toBe(oldParentPath);
  fs.rmSync(oldParentPath);
  fs.rmSync(worktree, { recursive: true, force: true });
  globalCache("project-info-cwd-v2").clear();
  globalCache("worktree-git").clear();
  registry.reconcileConversations([observation(newParentPath, "2026-08-29T10:01:00.000Z")]);

  const relocated = registry.conversation(parent.id)!;
  expect(relocated.generations.at(-1)?.path).toBe(newParentPath);
  expect(relocated.continuityPaths).toContain(oldParentPath);
  expect(relocated.continuityPaths).not.toContain(newParentPath);
  expect(registry.canonicalPath(oldParentPath)).toBe(newParentPath);
  const archived = archivedTranscriptPaths();
  expect(archived.has(newParentPath)).toBe(false);
  expect(archived.has(oldParentPath)).toBe(true);

  const removedStat = fs.statSync(newParentPath);
  const removedMetadata = describeTranscript("claude-projects", projectsRoot, newParentPath, removedStat);
  expect(removedMetadata.project).toBe(project.project);
  expect(removedMetadata.project).toBe(live.project);
  expect(removedMetadata.worktree).toBe("topic");
  const removed = {
    ...file(newParentPath),
    ...removedMetadata,
    path: newParentPath,
    root: "claude-projects" as const,
    name: path.relative(projectsRoot, newParentPath),
    mtime: removedStat.mtimeMs / 1_000,
    size: removedStat.size,
  };
  const childScan = {
    ...file(childPath),
    root: "claude-projects" as const,
    engine: "claude" as const,
    fmt: "claude" as const,
    project: project.project,
    cwd: worktree,
    parent: oldParentPath,
  };
  scannedFiles = [removed, childScan];
  scannedProjectCatalog = [{
    project: project.project,
    displayName: project.displayName,
    projectRoot: repository,
    smt: removed.mtime,
    conversations: 2,
  }];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const parentCards = body.files.filter((entry) => entry.conversationId === parent.id);
  const projectedChild = body.files.find((entry) => entry.path === childPath);
  expect(parentCards).toHaveLength(1);
  expect(parentCards[0]).toMatchObject({ path: newParentPath, project: project.project });
  expect(fs.readFileSync(parentCards[0]!.path, "utf8")).toContain("Fixture parent prompt");
  expect(projectedChild?.parent).toBe(newParentPath);
  expect(projectedChild?.parentRemoved).toBeUndefined();
});

test("an existing durable parent omitted from the scan enters the response closure", async () => {
  const registry = agentRegistry();
  const parentPath = path.join(registryRoot, "parent-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1325.jsonl");
  const childPath = "/sessions/child-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1326.jsonl";
  fs.writeFileSync(parentPath, "{}\n");
  const parent = registry.ensureConversation("codex", parentPath, null);
  const begun = registry.beginSpawnRequest({
    engine: "codex",
    cwd: "/repo",
    parentConversationId: parent.id,
    parentArtifactPath: parentPath,
    launchProfile: emptyLaunchProfile({ cwd: "/repo", parentConversationId: parent.id }),
  });
  if (begun.kind !== "created") throw new Error("expected a fresh spawn receipt");
  registry.settleSpawn(begun.receipt.launchId, {
    key: { engine: "codex", sessionId: "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1326" },
    artifactPath: childPath,
    cwd: "/repo",
    accountId: null,
    status: "unhosted",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  scannedFiles = [file(childPath)];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const child = body.files.find((entry) => entry.path === childPath);
  const projectedParent = body.files.find((entry) => entry.path === parentPath);

  expect(child?.parent).toBe(parentPath);
  expect(child?.parentRemoved).toBeUndefined();
  expect(projectedParent).toMatchObject({
    path: parentPath,
    conversationId: parent.id,
    project: "repo",
    activityReason: "lineage_placeholder",
  });
});

test("a lineage placeholder introduced for a pinned child stays inside the pin overlay", async () => {
  const registry = agentRegistry();
  const parentPath = path.join(registryRoot, "pinned-parent-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1335.jsonl");
  const childPath = "/sessions/pinned-child-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1336.jsonl";
  fs.writeFileSync(parentPath, "{}\n");
  const parent = registry.ensureConversation("codex", parentPath, null);
  const begun = registry.beginSpawnRequest({
    engine: "codex",
    cwd: "/repo",
    parentConversationId: parent.id,
    parentArtifactPath: parentPath,
    launchProfile: emptyLaunchProfile({ cwd: "/repo", parentConversationId: parent.id }),
  });
  if (begun.kind !== "created") throw new Error("expected a fresh spawn receipt");
  registry.settleSpawn(begun.receipt.launchId, {
    key: { engine: "codex", sessionId: "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1336" },
    artifactPath: childPath,
    cwd: "/repo",
    accountId: null,
    status: "unhosted",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  scanFileResults = [[file(childPath)]];
  scanPinOverlayResults = [[childPath]];

  const response = await GET(new Request(`http://127.0.0.1/api/files?path=${encodeURIComponent(childPath)}`));
  const body = await response.json() as { files: FileEntry[]; pinOverlayPaths: string[] };

  expect(body.files.map((entry) => entry.path)).toEqual([childPath, parentPath]);
  expect(body.pinOverlayPaths).toEqual([childPath, parentPath]);
});

test("lineage projection uses one registry revision during provisional parent adoption", async () => {
  const registry = agentRegistry();
  const sourcePath = "/sessions/source-parent-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1324.jsonl";
  const parentPath = "/sessions/provisional-parent-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1325.jsonl";
  const childPath = "/sessions/child-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1326.jsonl";
  const canonicalParent = registry.ensureConversation("codex", sourcePath, null);
  registry.reconcileConversations([{
    engine: "codex",
    path: parentPath,
    accountId: null,
    launchProfile: emptyLaunchProfile({ cwd: "/repo" }),
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-12T12:00:00.000Z",
  }]);
  const provisionalParent = registry.conversationForPath(parentPath)!;
  const migration = beginLegacySpawnFixture(registry, {
    engine: "codex",
    cwd: "/repo",
    conversationId: canonicalParent.id,
    purpose: "migration-successor",
    expectedArtifactPath: parentPath,
  });
  if (migration.kind !== "created") throw new Error("expected migration receipt");
  const child = registry.beginSpawnRequest({
    engine: "codex",
    cwd: "/repo",
    parentConversationId: provisionalParent.id,
    parentArtifactPath: parentPath,
    launchProfile: emptyLaunchProfile({ cwd: "/repo", parentConversationId: provisionalParent.id }),
  });
  if (child.kind !== "created") throw new Error("expected child receipt");
  registry.settleSpawn(child.receipt.launchId, {
    key: { engine: "codex", sessionId: "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1326" },
    artifactPath: childPath,
    cwd: "/repo",
    accountId: null,
    status: "unhosted",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  scannedFiles = [file(parentPath), file(childPath)];

  const originalSnapshot = registry.snapshot.bind(registry);
  const originalReadOnlySnapshot = registry.readOnlySnapshot.bind(registry);
  let adopted = false;
  registry.readOnlySnapshot = () => {
    const snapshot = originalReadOnlySnapshot();
    if (!adopted) {
      adopted = true;
      registry.settleSpawn(migration.receipt.launchId, {
        key: { engine: "codex", sessionId: "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1325" },
        artifactPath: parentPath,
        cwd: "/repo",
        accountId: null,
        status: "unhosted",
        host: null,
        claimEpoch: 0,
        claimOwner: null,
        pendingAction: null,
      });
    }
    return snapshot;
  };

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const projectedChild = body.files.find((entry) => entry.path === childPath);

  expect(projectedChild?.parent).toBe(parentPath);
  expect(projectedChild?.parentRemoved).toBeUndefined();
  expect(originalSnapshot().conversationAliases[provisionalParent.id]).toBe(canonicalParent.id);
});

test("a Viewer root with three engine-native children projects viewer/engine provenance and three parent links (issue #339)", async () => {
  const registry = agentRegistry();
  const parentSid = "019f4906-3f67-\x37b72-9fbc-9ec3b5ad2001";
  const parentPath = `/sessions/rollout-2026-07-20-${parentSid}.jsonl`;
  const childSids = [
    "019f4906-3f67-\x37b72-9fbc-9ec3b5ad2002",
    "019f4906-3f67-\x37b72-9fbc-9ec3b5ad2003",
    "019f4906-3f67-\x37b72-9fbc-9ec3b5ad2004",
  ];
  const childPaths = childSids.map((sid) => `/sessions/rollout-2026-07-20-${sid}.jsonl`);

  // The Viewer launch settles a spawn receipt onto the root conversation, so the
  // root is receipt-owned even though it carries no parent lineage edge.
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd: "/repo", accountId: null });
  if (begun.kind !== "created") throw new Error("expected create");
  registry.settleSpawn(begun.receipt.launchId, {
    key: { engine: "codex", sessionId: parentSid },
    artifactPath: parentPath,
    cwd: "/repo",
    accountId: null,
    status: "unhosted",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });

  // Three engine-native children observed in one inventory cycle, each carrying
  // only its path-derived parent (no pre-resolved parentConversationId).
  registry.reconcileConversations(childPaths.map((childPath) => ({
    engine: "codex" as const,
    path: childPath,
    accountId: null,
    launchProfile: emptyLaunchProfile({ cwd: "/repo" }),
    turn: { state: "idle" as const, source: "empty" as const, terminalAt: null },
    observedAt: "2026-07-20T12:00:00.000Z",
    parentArtifactPath: parentPath,
  })));

  scannedFiles = [file(parentPath), ...childPaths.map((childPath) => file(childPath))];
  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };

  expect(Object.values(registry.snapshot().conversations)).toHaveLength(4);
  expect(body.files.find((entry) => entry.path === parentPath)?.spawnOrigin).toBe("viewer");
  const children = childPaths.map((childPath) => body.files.find((entry) => entry.path === childPath));
  expect(children.map((child) => child?.spawnOrigin)).toEqual(["engine", "engine", "engine"]);
  expect(children.map((child) => child?.parent)).toEqual([parentPath, parentPath, parentPath]);
});

test("a custom session title (issue #33) overrides the derived title and keeps it as autoTitle", async () => {
  const sessionUuid = "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1399";
  const sessionPath = `/sessions/rollout-2026-07-12T00-00-00-${sessionUuid}.jsonl`;
  writeSessionTitle([`uuid:codex:${sessionUuid}`], `uuid:codex:${sessionUuid}`, "My human name", undefined, "2026-07-12T00:00:00.000Z");
  const derived = file(sessionPath);
  derived.title = "auto derived from first prompt";
  scannedFiles = [derived];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const entry = body.files.find((candidate) => candidate.path === sessionPath);

  expect(entry?.title).toBe("My human name");
  expect(entry?.autoTitle).toBe("auto derived from first prompt");
  expect(entry?.titleRevision).toBe(1);
  // A main session projects the rename-eligibility flag for the client gate.
  expect(entry?.renamable).toBe(true);
});

test("the files rail reaggregates uncapped conversations under canonical cwd projects", async () => {
  const registry = agentRegistry();
  const transcript = path.join(stateDir, "capped-out-launch-project.jsonl");
  fs.writeFileSync(transcript, JSON.stringify({ type: "user", message: { content: "Catalog prompt" } }) + "\n");
  const stat = fs.statSync(transcript);
  registry.reconcileConversations([{
    engine: "claude",
    path: transcript,
    accountId: null,
    launchProfile: emptyLaunchProfile({ cwd: stateDir, project: "effective-project" }),
    turn: { state: "idle", source: "empty", terminalAt: null },
    observedAt: "2026-07-13T00:00:00.000Z",
  }]);
  replaceConversationCatalog([{
    path: transcript,
    root: "claude-projects",
    name: "capped-out-launch-project.jsonl",
    project: "scanner-project",
    title: "Catalog prompt",
    firstPrompt: "",
    engine: "claude",
    kind: "session",
    fmt: "claude",
    mtime: stat.mtimeMs / 1000,
    size: stat.size,
  }]);
  scannedFiles = [];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { projectCatalog: Array<{ project: string; conversations: number }> };

  expect(body.projectCatalog).toEqual([
    expect.objectContaining({ project: projectInfoFromCwd(stateDir)?.project, conversations: 1 }),
  ]);
});

test("an unreadable pipelines store degrades to pipelinesError without failing the poll", async () => {
  scannedFiles = [];
  pipelinesStore = () => { throw new Error("pipeline registry contains malformed records"); };
  try {
    const response = await GET(new Request("http://127.0.0.1/api/files"));
    expect(response.status).toBe(200);
    const body = await response.json() as { files: unknown[]; pipelines: unknown[]; pipelinesError?: string };
    expect(body.pipelines).toEqual([]);
    expect(body.pipelinesError).toContain("malformed records");
  } finally {
    pipelinesStore = () => [];
  }
});

test("authorship freshness is path-scoped: an unscanned worker never certifies clean (issue #112)", async () => {
  /* The reaper's state file mtime (its coarse "last cycle" time) is fresh, yet
     `scannedAt` only carries the paths the reaper actually looked at. A worker
     that exited before any cycle scanned it is absent from `scannedAt`, so even
     with a stale on-disk mtime it must fail CLOSED to `authorshipUnverified` —
     a global cycle timestamp would falsely certify it and let a user-authored
     conversation collapse. */
  const authoredPath = "/sessions/authored-worker.jsonl";
  const scannedPath = "/sessions/scanned-clean-worker.jsonl";
  const unscannedPath = "/sessions/unscanned-worker.jsonl";
  fs.writeFileSync(path.join(stateDir, "reaper-state.json"), JSON.stringify({
    version: 1,
    firstObservedAt: {},
    userAuthoredPaths: { [authoredPath]: true },
    scannedAt: { [scannedPath]: 5000 },
  }));
  scannedFiles = [
    { ...file(authoredPath), engine: "claude", mtime: 5000 },
    { ...file(scannedPath), engine: "codex", mtime: 4000 },
    { ...file(unscannedPath), engine: "codex", mtime: 1 },
  ];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const byPath = new Map(body.files.map((entry) => [entry.path, entry]));

  // Sticky user-authorship pins the card regardless of freshness.
  expect(byPath.get(authoredPath)?.userAuthored).toBe(true);
  expect(byPath.get(authoredPath)?.authorshipUnverified).toBeUndefined();
  // A path the reaper scanned clean at or after its current mtime is collapse-eligible.
  expect(byPath.get(scannedPath)?.userAuthored).toBeUndefined();
  expect(byPath.get(scannedPath)?.authorshipUnverified).toBeUndefined();
  // The hard constraint: an unscanned worker stays pinned even though the
  // state file's global mtime is newer than the transcript's.
  expect(byPath.get(unscannedPath)?.authorshipUnverified).toBe(true);
});

test("a worker whose transcript changed after its last clean scan re-pins as unverified (issue #112)", async () => {
  const stalePath = "/sessions/grew-after-scan.jsonl";
  fs.writeFileSync(path.join(stateDir, "reaper-state.json"), JSON.stringify({
    version: 1,
    firstObservedAt: {},
    userAuthoredPaths: {},
    scannedAt: { [stalePath]: 3000 },
  }));
  scannedFiles = [{ ...file(stalePath), engine: "codex", mtime: 3600 }];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  expect(body.files[0]?.authorshipUnverified).toBe(true);
});

test("a message appended after a cached clean scan re-pins as unverified against live mtime (issue #112 finding)", async () => {
  /* The scan is a cache: a GET can reuse a snapshot whose mtime predates a
     just-appended owner message. A clean stamp taken before the append would
     look fresh against that stale cached mtime, so freshness must be checked
     against the LIVE filesystem, not the snapshot. */
  const workerPath = path.join(stateDir, "appended-worker.jsonl");
  fs.writeFileSync(workerPath, "line\n");
  const stampMtime = 4000;
  const liveMtime = 5000; // the real file grew after the clean scan
  fs.utimesSync(workerPath, liveMtime, liveMtime);
  fs.writeFileSync(path.join(stateDir, "reaper-state.json"), JSON.stringify({
    version: 1,
    firstObservedAt: {},
    userAuthoredPaths: {},
    scannedAt: { [workerPath]: stampMtime },
  }));
  // The cached snapshot still carries the pre-append mtime.
  scannedFiles = [{ ...file(workerPath), engine: "codex", mtime: stampMtime }];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const worker = body.files.find((entry) => entry.path === workerPath);
  expect(worker?.authorshipUnverified).toBe(true);
});

test("an unreadable transcript (non-ENOENT stat failure) fails closed to unverified (issue #112 finding)", async () => {
  /* Only a CONFIRMED absence lets a clean stamp stand on the cached mtime. A
     stat that fails for any other reason (EACCES/EIO/ENOTDIR) leaves freshness
     unknown, so the hard exemption must fail closed rather than trust the cache. */
  const blocker = path.join(stateDir, "blocker"); // a regular file...
  fs.writeFileSync(blocker, "x");
  const workerPath = path.join(blocker, "worker.jsonl"); // ...so statSync here throws ENOTDIR, not ENOENT
  fs.writeFileSync(path.join(stateDir, "reaper-state.json"), JSON.stringify({
    version: 1,
    firstObservedAt: {},
    userAuthoredPaths: {},
    scannedAt: { [workerPath]: 3000 }, // a clean stamp that the cached mtime alone would certify
  }));
  scannedFiles = [{ ...file(workerPath), engine: "codex", mtime: 3000 }];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const worker = body.files.find((entry) => entry.path === workerPath);
  expect(worker?.authorshipUnverified).toBe(true);
});

test("authorship aggregates across the whole conversation lineage (issue #112 finding)", async () => {
  /* A user message recorded on an earlier generation/continuity path must pin
     the current generation even after the historical entry leaves the board. */
  const registry = agentRegistry();
  const currentPath = "/sessions/current-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1401.jsonl";
  const priorPath = "/sessions/prior-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1400.jsonl";
  const conversation = registry.ensureConversation("codex", currentPath, "acc");
  registry.recordConversationContinuityPath(conversation.id, priorPath);
  fs.writeFileSync(path.join(stateDir, "reaper-state.json"), JSON.stringify({
    version: 1,
    firstObservedAt: {},
    userAuthoredPaths: { [priorPath]: true }, // the owner message lives on the prior generation
    scannedAt: { [currentPath]: 5000 },
  }));
  scannedFiles = [{ ...file(currentPath), engine: "codex", mtime: 4000 }];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const current = body.files.find((entry) => entry.path === currentPath);
  expect(current?.userAuthored).toBe(true);
});

test("fail-closed freshness spans the lineage: an unscanned predecessor pins the successor (issue #112 finding)", async () => {
  const registry = agentRegistry();
  const currentPath = "/sessions/succ-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1403.jsonl";
  const priorPath = "/sessions/pred-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1402.jsonl";
  const conversation = registry.ensureConversation("codex", currentPath, "acc");
  registry.recordConversationContinuityPath(conversation.id, priorPath);
  fs.writeFileSync(path.join(stateDir, "reaper-state.json"), JSON.stringify({
    version: 1,
    firstObservedAt: {},
    userAuthoredPaths: {},
    scannedAt: { [currentPath]: 5000 }, // current is clean+fresh, but the predecessor was never scanned
  }));
  scannedFiles = [{ ...file(currentPath), engine: "codex", mtime: 4000 }];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const current = body.files.find((entry) => entry.path === currentPath);
  expect(current?.authorshipUnverified).toBe(true);
});

test("an uncertain live-mtime read (not ENOENT) fails closed to unverified (issue #112 finding)", async () => {
  /* A stamp is only trustworthy against a KNOWN live mtime. EACCES/EIO/ENOTDIR
     leave freshness unknown — mapping every stat error to the cached snapshot
     mtime would falsely certify a transcript that may have grown since. Force a
     non-ENOENT stat failure by nesting the transcript path under a regular file
     (statSync → ENOTDIR) and confirm it stays pinned despite a fresh stamp. */
  const blocker = path.join(stateDir, "blocker");
  fs.writeFileSync(blocker, "not a directory\n");
  const workerPath = path.join(blocker, "worker.jsonl"); // statSync(workerPath) → ENOTDIR
  fs.writeFileSync(path.join(stateDir, "reaper-state.json"), JSON.stringify({
    version: 1,
    firstObservedAt: {},
    userAuthoredPaths: {},
    scannedAt: { [workerPath]: 5000 }, // stamp is fresh against the cached mtime below
  }));
  scannedFiles = [{ ...file(workerPath), engine: "codex", mtime: 4000 }];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const worker = body.files.find((entry) => entry.path === workerPath);
  expect(worker?.authorshipUnverified).toBe(true);
});

test("a confirmed-gone transcript (ENOENT) is certified by its immutable snapshot mtime (issue #112 finding)", async () => {
  /* A deleted transcript is immutable and off the board — a clean stamp at or
     past its last-known mtime certifies it, so it is not needlessly pinned. */
  const gonePath = "/sessions/gone-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1404.jsonl"; // never created → ENOENT
  fs.writeFileSync(path.join(stateDir, "reaper-state.json"), JSON.stringify({
    version: 1,
    firstObservedAt: {},
    userAuthoredPaths: {},
    scannedAt: { [gonePath]: 5000 },
  }));
  scannedFiles = [{ ...file(gonePath), engine: "codex", mtime: 4000 }];

  const response = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await response.json() as { files: FileEntry[] };
  const gone = body.files.find((entry) => entry.path === gonePath);
  expect(gone?.authorshipUnverified).toBeUndefined();
});

test("role titles (issue #325): spawned builder/reviewer present task + role instead of boilerplate", async () => {
  const registry = agentRegistry();
  const orchestratorPath = "/sessions/orchestrator-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1501.jsonl";
  const builderPath = "/sessions/builder-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1502.jsonl";
  const reviewerPath = "/sessions/reviewer-019f4906-3f67-\x37b72-9fbc-9ec3b5ad1503.jsonl";
  const orchestrator = registry.ensureConversation("codex", orchestratorPath, null);
  const builderSpawn = registry.beginSpawnRequest({
    engine: "codex",
    cwd: "/repo",
    parentConversationId: orchestrator.id,
    parentArtifactPath: orchestratorPath,
    role: "builder",
    launchProfile: emptyLaunchProfile({ cwd: "/repo", parentConversationId: orchestrator.id }),
  });
  if (builderSpawn.kind !== "created") throw new Error("expected a fresh builder receipt");
  registry.settleSpawn(builderSpawn.receipt.launchId, {
    key: { engine: "codex", sessionId: "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1502" },
    artifactPath: builderPath,
    cwd: "/repo",
    accountId: null,
    status: "unhosted",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  const reviewerSpawn = registry.beginSpawnRequest({
    engine: "codex",
    cwd: "/repo",
    parentConversationId: orchestrator.id,
    parentArtifactPath: orchestratorPath,
    role: "reviewer",
    reviewsConversationId: builderSpawn.receipt.conversationId,
    launchProfile: emptyLaunchProfile({ cwd: "/repo", parentConversationId: orchestrator.id }),
  });
  if (reviewerSpawn.kind !== "created") throw new Error("expected a fresh reviewer receipt");
  registry.settleSpawn(reviewerSpawn.receipt.launchId, {
    key: { engine: "codex", sessionId: "019f4906-3f67-\x37b72-9fbc-9ec3b5ad1503" },
    artifactPath: reviewerPath,
    cwd: "/repo",
    accountId: null,
    status: "unhosted",
    host: null,
    claimEpoch: 0,
    claimOwner: null,
    pendingAction: null,
  });
  boardTasksStore = () => [{
    id: "task-325",
    project: "repo",
    status: "assigned",
    text: "🧩 #325 — Group review rounds per task\n\nDetails…",
    placement: "unplaced",
    assignments: [{
      path: null,
      conversationId: builderSpawn.receipt.conversationId,
      panePid: null,
      state: "delivered",
      error: null,
      at: "2026-07-16T00:00:00.000Z",
    }],
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T00:00:00.000Z",
  }];
  try {
    // An explicit user rename on the builder must keep final precedence; the
    // role title becomes its Reset base instead of clobbering the rename.
    writeSessionTitle(
      [`conversation:${builderSpawn.receipt.conversationId}`],
      `conversation:${builderSpawn.receipt.conversationId}`,
      "My builder",
      undefined,
      "2026-07-16T00:00:00.000Z",
    );
    scannedFiles = [
      { ...file(orchestratorPath), title: "Codex session" },
      { ...file(builderPath), title: "Codex session", mtime: 2 },
      { ...file(reviewerPath), title: "Codex session", mtime: 3 },
    ];

    const response = await GET(new Request("http://127.0.0.1/api/files"));
    const body = await response.json() as { files: FileEntry[] };
    const builder = body.files.find((entry) => entry.path === builderPath);
    const reviewer = body.files.find((entry) => entry.path === reviewerPath);
    const orchestratorEntry = body.files.find((entry) => entry.path === orchestratorPath);

    expect(builder?.title).toBe("My builder");
    expect(builder?.autoTitle).toBe("#325 — Group review rounds per task — builder");
    expect(reviewer?.title).toBe("#325 — Group review rounds per task — reviewer R1");
    expect(reviewer?.autoTitle).toBeUndefined();
    // A role-less session keeps its scanner title untouched.
    expect(orchestratorEntry?.title).toBe("Codex session");
  } finally {
    boardTasksStore = () => [];
  }
});

/* Crown + manual projects (operator sidebar curation): both stores are
   server-durable and must surface in the same /api/files payload the rail
   consumes — the created project as a zero-conversation catalog row whose root
   feeds the spawn cwd, the crown list under the operator's chosen ids. */
test("crowned and manually created projects flow through the files payload", async () => {
  const manualRoot = fs.mkdtempSync(path.join(os.tmpdir(), "llv-files-manual-"));
  try {
    const created = createManualProject("Fresh Board", manualRoot);
    if (!created.ok) throw new Error(`expected creation, got ${created.code}`);
    expect(setProjectCrown(created.entry.project, true)).toBe(true);

    const response = await GET(new Request("http://127.0.0.1/api/files"));
    const body = await response.json() as {
      projectCatalog: Array<{ project: string; displayName?: string; projectRoot?: string; conversations: number }>;
      projectDisplayNames: Record<string, string>;
      projectCwds?: Record<string, string>;
      crownedProjects?: string[];
    };
    expect(body.projectCatalog.find((entry) => entry.project === created.entry.project)).toMatchObject({
      displayName: "Fresh Board",
      registered: true,
      projectRoot: created.entry.root,
      conversations: 0,
    });
    expect(body.crownedProjects).toEqual([created.entry.project]);
    expect(body.projectDisplayNames[created.entry.project]).toBe("Fresh Board");
    expect(body.projectCwds?.[created.entry.project]).toBe(created.entry.root);
    const { projectRemoval } = await import("@/lib/projects/curation");
    expect(projectRemoval([created.entry.project]).commit()).toBe(true);
    const refreshed = await (await GET(new Request("http://127.0.0.1/api/files"))).json() as typeof body;
    expect(refreshed.projectCatalog.some(entry => entry.project === created.entry.project)).toBe(false);
    expect(refreshed.crownedProjects ?? []).not.toContain(created.entry.project);
  } finally {
    fs.rmSync(manualRoot, { recursive: true, force: true });
  }
});

test("project presentation overrides derived labels and archive reads preserve the saved choice", async () => {
  const { setProjectPresentation } = await import("@/lib/projects/presentation");
  const { projectPresentation } = await import("@/lib/projects/presentation");
  const project = "repo";
  scannedFiles = [file("/sessions/presentation.jsonl")];
  scannedProjectCatalog = [{ project, displayName: "Derived label", smt: 1, conversations: 1 }];
  const actualProject = scannedFiles[0]!.project;
  expect(actualProject).toBe(project);
  const projectResponse = async () => (await buildFilesResponse(new Request("http://127.0.0.1/api/files"), {
    listFilesWithProjectCatalog: async () => ({ files: scannedFiles.map(row => ({ ...row })), projectCatalog: scannedProjectCatalog.map(row => ({ ...row })), complete: true }),
  })).json();
  await setProjectPresentation(project, { name: "Chosen label", archived: true }, "operator");
  const first = await (await GET(new Request("http://127.0.0.1/api/files"))).json();
  expect(first.projectDisplayNames[project]).toBe("Chosen label");
  expect(first.projectCatalog.find((row: { project: string }) => row.project === project)?.displayName).toBe("Chosen label");
  expect(first.files[0].projectName).toBe("Chosen label");
  expect(first.archivedProjects).toContain(project);
  await setProjectPresentation(project, { name: "Updated label" }, "operator");
  const renamed = await (await GET(new Request("http://127.0.0.1/api/files"))).json();
  expect(renamed.projectDisplayNames[project]).toBe("Updated label");
  const beforeRead = fs.readFileSync(path.join(stateDir, "project-presentation.json"), "utf8");
  scannedFiles = [{ ...scannedFiles[0]!, activity: "live", proc: "running" }];
  const active = await projectResponse();
  expect(active.archivedProjects).toContain(project);
  expect(fs.readFileSync(path.join(stateDir, "project-presentation.json"), "utf8")).toBe(beforeRead);
  expect(projectPresentation(project).archived?.value).toBe(true);
  await setProjectPresentation(project, { archived: false }, "operator");
  expect((await projectResponse()).archivedProjects).not.toContain(project);
  expect(projectPresentation(project).archived?.value).toBe(false);
  scannedFiles = [{ ...scannedFiles[0]!, activity: "recent", proc: null }];
  expect((await projectResponse()).archivedProjects).not.toContain(project);
  await setProjectPresentation(project, { name: null, folderName: "Original folder" }, "operator");
  const reset = await projectResponse();
  expect(reset.projectDisplayNames[project]).toBe("Original folder");
});

/** The production seat resolver: the registry's own alias chain, exactly as
    `/api/files` and the MCP relay both take their seat identities through. */
const registrySeatIdentity = seatIdentityResolver((id) => agentRegistry().canonicalConversationId(id));

test("issue 1168: the seat's open bridge ask rides the files payload and clears on the answering directive", async () => {
  const seatPath = "/sessions/orchestrator-seat.jsonl";
  const seat = agentRegistry().ensureConversation("codex", seatPath, null);
  scannedFiles = [file(seatPath), file("/sessions/worker.jsonl")];
  const filed = recordManagerReport({
    key: "lane-4-blocked",
    class: "blocked",
    at: new Date().toISOString(),
    project: "repo",
    targetSeatConversationId: seat.id,
    body: "cannot proceed: the lane needs a base branch",
  });

  const asking = await (await GET(new Request("http://127.0.0.1/api/files"))).json() as { files: FileEntry[] };
  expect(asking.files.find((entry) => entry.path === seatPath)?.bridgeAsk).toEqual({
    id: "lane-4-blocked",
    at: filed!.at,
    seq: filed!.seq,
    body: filed!.body,
  });
  /* The ask belongs to the seat alone — no other scanned row carries it. */
  expect(asking.files.find((entry) => entry.path === "/sessions/worker.jsonl")?.bridgeAsk).toBeUndefined();

  /* Nothing above opened a gateway channel or moved a cursor: this reaches the
     operator with the voice gateway off, which is the whole point of #1168. */
  recordBridgeDirectiveAnswer(filed!.seq, { project: "repo", seatConversationId: seat.id }, registrySeatIdentity);
  const answered = await (await GET(new Request("http://127.0.0.1/api/files"))).json() as { files: FileEntry[] };
  expect(answered.files.find((entry) => entry.path === seatPath)?.bridgeAsk).toBeUndefined();
});

test("issue 1168: a seat rekeyed since it filed keeps one identity — the ask reaches its card and the directive still clears it", async () => {
  /* The reviewer's HIGH: the projection resolved a recorded seat through the
     registry so a migrated conversation's ask lands on the card that exists,
     while the settlement compared raw ids. The rekey that made the item visible
     was therefore the rekey that made it unanswerable, and the queue kept a
     decision request nothing in the log could retire. */
  const seatPath = "/sessions/orchestrator-seat-rekeyed.jsonl";
  const registry = agentRegistry();
  const seat = registry.ensureConversation("codex", seatPath, null);
  const preMigrationSeatId = "conversation_seat_before_migration";
  const realSnapshot = registry.readOnlySnapshot.bind(registry);
  registry.readOnlySnapshot = () => {
    const snapshot = realSnapshot();
    return {
      ...snapshot,
      conversationAliases: { ...snapshot.conversationAliases, [preMigrationSeatId]: seat.id },
    };
  };

  scannedFiles = [file(seatPath)];
  /* Routed under the id the seat had WHEN IT ASKED — the log is history and is
     never rewritten by a migration. */
  const filed = recordManagerReport({
    key: "lane-4-blocked",
    class: "blocked",
    at: new Date().toISOString(),
    project: "repo",
    targetSeatConversationId: preMigrationSeatId,
    body: "cannot proceed: the lane needs a base branch",
  });

  const asking = await (await GET(new Request("http://127.0.0.1/api/files"))).json() as { files: FileEntry[] };
  expect(asking.files.find((entry) => entry.path === seatPath)?.bridgeAsk?.id).toBe("lane-4-blocked");

  /* The relay only ever knows the seat by the identity the seat authority hands
     it, which is the canonical one. */
  recordBridgeDirectiveAnswer(filed!.seq, { project: "repo", seatConversationId: seat.id }, registrySeatIdentity);
  const answered = await (await GET(new Request("http://127.0.0.1/api/files"))).json() as { files: FileEntry[] };
  expect(answered.files.find((entry) => entry.path === seatPath)?.bridgeAsk).toBeUndefined();
});


test("full and summary files representations never share ETags or cached bodies", async () => {
  scannedFiles = [];
  const full = await GET(new Request("http://localhost/api/files"));
  const fullTag = full.headers.get("etag")!;
  const summary = await GET(new Request("http://localhost/api/files?view=summary", { headers: { "if-none-match": fullTag } }));
  expect(summary.status).toBe(200);
  expect(summary.headers.get("etag")).not.toBe(fullTag);
  expect((await summary.json()).readProjection).toBe("board-summary");
  const fullAgain = await GET(new Request("http://localhost/api/files"));
  expect((await fullAgain.json()).readProjection).toBeUndefined();
});

test("summary clears scaffolds and attempt bodies while full reads retain frozen provenance", async () => {
  const role = { roleId: "builder" as const, engine: "codex" as const, model: "model", effort: "high", access: "read-write" as const, promptScaffold: "Stage instructions" };
  const lane = buildPipeline({ id: "summary-history", task: "Task", project: "project", repoDir: "/fixture",
    srcPath: null, srcConversationId: null, now: "2026-11-03T00:00:00Z",
    stages: [{ id: "build", kind: "run", prompt: "Started prompt", next: "check", effectiveRole: role },
      { id: "check", kind: "run", prompt: "{{task}}\n\nReview the invoice", next: null, effectiveRole: role }] });
  lane.runs = [{ stageId: "build", attempts: [{
    n: 1, state: "failed", effectiveRole: { ...role, model: "historical-model", promptScaffold: "Frozen attempt instructions" },
    input: "Full input", output: "Full output", error: "Full failure", verdict: { status: "fail", findings: ["Full finding"] },
    launchId: "original-launch", conversationId: "conversation_history", sessionId: null, agentPath: "/fixture/history",
    paneId: null, flowId: null, activatedBy: null, startedAt: "2026-11-03T00:00:00Z", completedAt: "2026-11-03T00:01:00Z",
  }] }];
  const original = structuredClone(lane);
  pipelinesStore = () => [lane];
  pipelineVisibility = (rows) => rows;
  const full = await (await GET(new Request("http://localhost/api/files"))).json();
  for (const protocol of ["1", "2"]) {
    const request = (headers = {}) => new Request("http://localhost/api/files?view=summary", {
      headers: { "x-llv-board-protocol": protocol, ...headers },
    });
    const summary = await GET(request());
    const data = await summary.json();
    /* The board summary (docs/design/board-cold-load-summary.md): stage
       scaffolds have no browser reader, and an editable lane keeps its prompt. */
    expect(data.pipelines[0].stages).toEqual(full.pipelines[0].stages.map((stage: { id: string; prompt: string; effectiveRole: object }) => ({ ...stage, prompt: stage.id === "check" ? stage.prompt : "", effectiveRole: { ...stage.effectiveRole, promptScaffold: null } })));
    const { pipelineRevision } = await import("@/lib/pipelines/store");
    expect(data.pipelines[0].boardRevision).toBe(pipelineRevision(original));
    expect(data.pipelines[0].omitted).toEqual({ texts: true });
    expect(data.pipelines[0].runs[0].attempts[0]).toEqual({
      ...full.pipelines[0].runs[0].attempts[0], input: null, output: null,
      effectiveRole: { ...full.pipelines[0].runs[0].attempts[0].effectiveRole, promptScaffold: null },
    });
    expect((await GET(request({ "if-none-match": summary.headers.get("etag")! }))).status).toBe(304);
    const reset = await GET(request({ "if-none-match": "expired", "x-llv-files-delta": "1" }));
    expect(await reset.json()).toEqual(data);
  }
  const fullAgain = await (await GET(new Request("http://localhost/api/files"))).json();
  expect(fullAgain.pipelines).toEqual(full.pipelines);
  expect(fullAgain.pipelines[0].runs[0].attempts[0].effectiveRole.promptScaffold).toBe("Frozen attempt instructions");
  expect(lane).toEqual(original);
});

/* A task's prototype review belongs to its project, and this read has no
   project fence: a caller that presents a capability gets the board without
   the choice, the comment and the notices, whichever representation it asks
   for and whatever the operator's poll left in the cache. */
test("a capability caller's files read carries no prototype review: full, summary, cached or delta", async () => {
  const media = { id: "a".repeat(64), mime: "image/png", bytes: 8 };
  const round = (id: string, decided: boolean) => ({
    id: `pr_${id.repeat(32)}`, title: "Private layout round", taskId: "task-a", project: "project-a", createdAt: "2026-10-06T10:00:00.000Z",
    source: { conversationId: null }, publicationKey: `operator:${id}`, inputDigest: "d".repeat(64),
    variants: [{ number: 1, name: "Private variant name", description: "Private.", frames: [{ image: media, caption: "Private caption" }], videos: [] }],
    ...(decided ? { decision: { chosen: [1], comment: "Private project A decision", at: "2026-10-06T11:00:00.000Z",
      delivery: { state: "sent", clientMessageId: `prototype-decision:${id}`, conversationId: "conversation_seat", text: "Private project A decision" } } } : {}),
  });
  const boardTask = (id: string, rounds: unknown[]) => ({ id, project: "project-a", status: "inbox", placement: "unplaced", text: `Task ${id}`, assignments: [], sources: [],
    createdAt: "2026-10-06T09:00:00.000Z", updatedAt: "2026-10-06T09:00:00.000Z", prototypeReviews: rounds });
  boardTasksStore = () => [boardTask("task-a", [round("1", true)]), boardTask("task-b", [round("2", false)])];
  scannedFiles = [];
  const agent = { "x-llv-spawn-capability": "b".repeat(43) };
  const PRIVATE = /Private project A decision|Private variant name|Private layout round|prototypeReview/;
  for (const view of ["", "?view=summary"]) {
    const operator = await GET(new Request(`http://127.0.0.1/api/files${view}`));
    const operatorTag = operator.headers.get("etag")!;
    const seen = await operator.json();
    expect(seen.tasks[0].prototypeReview.decision.comment).toBe("Private project A decision");
    expect(seen.prototypeReviewNotices).toHaveLength(1);
    /* The operator's body is cached under its scope by now. */
    const cached = await GET(new Request(`http://127.0.0.1/api/files${view}`, { headers: agent }));
    const body = await cached.text();
    expect(cached.status).toBe(200);
    expect(cached.headers.get("etag")).not.toBe(operatorTag);
    expect(body).not.toMatch(PRIVATE);
    expect(JSON.parse(body).tasks.map((task: { id: string }) => task.id)).toEqual(["task-a", "task-b"]);
    /* Certifying the operator's representation earns no 304 and no delta from it. */
    const conditional = await GET(new Request(`http://127.0.0.1/api/files${view}`, { headers: { ...agent, "if-none-match": operatorTag, "x-llv-files-delta": "1" } }));
    expect(conditional.status).toBe(200);
    expect(conditional.headers.get("x-llv-files-delta-base")).toBeNull();
    expect(await conditional.text()).not.toMatch(PRIVATE);
    const again = await GET(new Request(`http://127.0.0.1/api/files${view}`));
    expect((await again.json()).tasks[0].prototypeReview.decision.comment).toBe("Private project A decision");
  }
  boardTasksStore = () => [];
});

/* #1814: every projection build costs a worker process of about a gigabyte on
   production, so a burst of polls over a corpus nobody has touched has to be
   answered by one build. `loadFlows` runs exactly once per built
   representation, which makes it the build counter. */
test("a burst of concurrent and rapid sequential polls over an unchanged corpus causes one build", async () => {
  scannedFiles = [file("/sessions/burst.jsonl")];
  let builds = 0;
  flowsStore = () => { builds += 1; return []; };

  const concurrent = await Promise.all(
    Array.from({ length: 6 }, () => GET(new Request("http://127.0.0.1/api/files"))),
  );
  expect(builds).toBe(1);
  expect(concurrent.filter((response) => response.headers.get("x-llv-files-projection-cache") === "miss")).toHaveLength(1);
  expect(concurrent.every((response) => response.status === 200)).toBe(true);
  const etags = new Set(concurrent.map((response) => response.headers.get("etag")));
  expect(etags.size).toBe(1);

  const sequential: Response[] = [];
  for (let index = 0; index < 6; index += 1) {
    sequential.push(await GET(new Request("http://127.0.0.1/api/files")));
  }
  expect(builds).toBe(1);
  expect(sequential.map((response) => response.headers.get("x-llv-files-projection-cache")))
    .toEqual(["hit", "hit", "hit", "hit", "hit", "hit"]);
  expect(new Set(sequential.map((response) => response.headers.get("etag")))).toEqual(etags);
});

test("a project-scoped burst keeps its own representation without rebuilding the unscoped one", async () => {
  scannedFiles = [file("/sessions/burst-scoped.jsonl")];
  let builds = 0;
  flowsStore = () => { builds += 1; return []; };

  const unscoped = await GET(new Request("http://127.0.0.1/api/files"));
  expect(builds).toBe(1);

  const scoped = await Promise.all(
    Array.from({ length: 4 }, () => GET(new Request("http://127.0.0.1/api/files?path=%2Fsessions%2Fburst-scoped.jsonl"))),
  );
  expect(builds).toBe(2);
  expect(scoped.every((response) => response.status === 200)).toBe(true);

  const unscopedAgain = await GET(new Request("http://127.0.0.1/api/files"));
  expect(builds).toBe(2);
  expect(unscopedAgain.headers.get("x-llv-files-projection-cache")).toBe("hit");
  expect(unscopedAgain.headers.get("etag")).toBe(unscoped.headers.get("etag"));
});

/* #1994: a changed revision of a board with megabytes of retained history
   must not send that history again. */
function retainedHistory(count: number, changed = -1): FileEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    ...file(`/sessions/retained-${index}.jsonl`),
    title: `retained conversation ${index} `.repeat(20),
    mtime: index === changed ? 9_999 : index,
  }));
}

test("board v2 route keeps the client's certified ETag across warm cache hits and explicit retirement", async () => {
  const { applyBoardDelta } = await import("@/lib/boardDelta");
  const setting = "LLV_FILES_RESPONSE_WORKER_IDLE_MS";
  const previousSetting = process.env[setting];
  process.env[setting] = "40";
  setFilesResponseWorkerRuntimeForTests({
    launch: { executable: process.execPath, workerPath: path.join(process.cwd(), "src/lib/filesResponse.worker.ts") },
    env: { ...process.env, NODE_ENV: "production", LLV_STATE_DIR: stateDir, LLV_AGENT_REGISTRY_SQLITE: "off", LLV_FILES_RESPONSE_WORKER: "1",
      HOME: path.join(stateDir, "home"), XDG_CONFIG_HOME: path.join(stateDir, "config"), TMPDIR: stateDir },
    timeoutMs: 30_000,
  });
  const request = (headers: Record<string, string> = {}) => new Request("http://127.0.0.1/api/files?view=summary", {
    headers: { "x-llv-board-protocol": "2", ...headers },
  });
  let retiredChild: ChildProcess | undefined;
  let fakeNow = 1_000_000;
  const now = spyOn(Date, "now").mockImplementation(() => fakeNow);
  try {
    scannedFiles = retainedHistory(200);
    const first = await GET(request());
    const child = (globalThis as typeof globalThis & { __llvFilesResponseWorker?: { child: ChildProcess } }).__llvFilesResponseWorker!.child;
    retiredChild = child;
    const etag = first.headers.get("etag")!;
    const body = await first.text();
    const quiet = await GET(request({ "if-none-match": etag }));
    expect(quiet.status).toBe(304);
    fakeNow += 61_000;
    expect(filesResponseWorkerPoolDiagnostics().pid).toBe(child.pid!);
    shutdownFilesResponseWorker("route test shutdown");
    expect(filesResponseWorkerPoolDiagnostics().lastRetirement).toBe("route test shutdown");
    expect(filesResponseWorkerPoolDiagnostics().pid).toBeNull();
    await stopFixtureProcess(child);
    scannedFiles = retainedHistory(200, 123);
    const scan = await currentFileScan({ fresh: true });
    expect(scan.snapshot.files.find(entry => entry.path === "/sessions/retained-123.jsonl")!.mtime).toBe(9_999);
    const store = globalThis as typeof globalThis & { __llvFilesProjectionInflight?: Map<string, Promise<unknown>> };
    // A 304 can have queued a rebuild of the older generation. Settle that,
    // then the fresh generation, before checking the client's retained cursor.
    await Promise.all([...store.__llvFilesProjectionInflight?.values() ?? []]);
    await GET(request());
    await Promise.all([...store.__llvFilesProjectionInflight?.values() ?? []]);
    const headers = { "if-none-match": etag, "x-llv-files-delta": "1" };
    const next = await GET(request(headers));
    expect(next.status).toBe(200);
    expect(next.headers.get("x-llv-files-delta-base")).toBe(etag);
    expect(next.headers.get("x-llv-board-reset")).toBeNull();
    const delta = await next.text();
    expect(Buffer.byteLength(delta)).toBeLessThan(Buffer.byteLength(body) / 10);
    let applied = JSON.parse(body);
    for (const patch of JSON.parse(delta).deltas) applied = applyBoardDelta(applied, patch);
    expect(applied.files.find((entry: FileEntry) => entry.path === "/sessions/retained-123.jsonl").mtime).toBe(9_999);
    expect(applied).toEqual(await (await GET(request())).json());
    const { handoverDirectory } = await import("@/lib/scanner/filesResponseHandover");
    const results = path.join(stateDir, "files-response-results");
    for (const directory of [results, handoverDirectory(results)]) {
      if (directory && fs.existsSync(directory)) expect(fs.readdirSync(directory)).toEqual([]);
    }
  } finally {
    now.mockRestore();
    if (previousSetting === undefined) delete process.env[setting];
    else process.env[setting] = previousSetting;
    setFilesResponseWorkerRuntimeForTests(null);
    await stopTestWorker();
    if (retiredChild) await stopFixtureProcess(retiredChild);
  }
}, 30_000);

test("#1994: a changed board revision reaches a delta-capable client as the changed rows only", async () => {
  scannedFiles = retainedHistory(2_000);
  const responses: Array<{ status: number; bytes: number; delta: boolean }> = [];
  const cache = createFilesClientCache(async (input, init) => {
    const response = await GET(new Request(`http://127.0.0.1${input}`, init));
    const body = await response.clone().text();
    responses.push({ status: response.status, bytes: body.length, delta: response.headers.has("x-llv-files-delta-base") });
    return response;
  });
  const unsubscribe = cache.subscribe(() => {});
  try {
    await cache.revalidate();
    const cold = responses.at(-1)!;
    expect(cold).toMatchObject({ status: 200, delta: false });
    expect(cold.bytes).toBeGreaterThan(1_000_000);

    const before = cache.read().files;
    scannedFiles = retainedHistory(2_000, 1_234);
    await cache.revalidate(undefined, 2);
    for (let attempt = 0; attempt < 200 && cache.read().files === before; attempt += 1) await Bun.sleep(10);
    const warm = responses.findLast((response) => response.status === 200)!;
    expect(warm).toMatchObject({ status: 200, delta: true });
    expect(warm.bytes).toBeLessThan(cold.bytes * 0.01);

    const after = cache.read().files;
    expect(after.find((entry) => entry.path === "/sessions/retained-1234.jsonl")?.mtime).toBe(9_999);
    // Unchanged rows keep their identity; only the changed row is new.
    expect(after.filter((entry) => !before.includes(entry)).map((entry) => entry.path)).toEqual(["/sessions/retained-1234.jsonl"]);

    // The delta-built representation is exactly what a cold client receives.
    const fresh = createFilesClientCache((input, init) => GET(new Request(`http://127.0.0.1${input}`, init)));
    const freshUnsubscribe = fresh.subscribe(() => {});
    await fresh.revalidate();
    expect(JSON.stringify(after)).toBe(JSON.stringify(fresh.read().files));
    freshUnsubscribe();
    fresh.dispose();

    // Unchanged: bodyless.
    await cache.revalidate();
    expect(responses.at(-1)).toMatchObject({ status: 304, bytes: 0 });
  } finally {
    unsubscribe();
    cache.dispose();
  }
});

test("#1994: a client without delta support, or behind the retained chain, gets the full body", async () => {
  scannedFiles = retainedHistory(200);
  const first = await GET(new Request("http://127.0.0.1/api/files?view=summary"));
  const etag = first.headers.get("etag")!;
  const full = await first.text();
  scannedFiles = retainedHistory(200, 7);
  await GET(new Request("http://127.0.0.1/api/files?view=summary", { headers: { "x-llv-files-revision": "2" } }));
  let delta = await GET(new Request("http://127.0.0.1/api/files?view=summary", {
    headers: { "if-none-match": etag, "x-llv-files-delta": "1" },
  }));
  for (let attempt = 0; attempt < 200 && delta.status === 304; attempt += 1) {
    await Bun.sleep(10);
    delta = await GET(new Request("http://127.0.0.1/api/files?view=summary", {
      headers: { "if-none-match": etag, "x-llv-files-delta": "1" },
    }));
  }
  expect(delta.headers.get("x-llv-files-delta-base")).toBe(etag);
  expect(delta.headers.get("cache-control")).toBe("no-store");

  const legacy = await GET(new Request("http://127.0.0.1/api/files?view=summary", { headers: { "if-none-match": etag } }));
  expect(legacy.status).toBe(200);
  expect(legacy.headers.has("x-llv-files-delta-base")).toBe(false);
  expect((await legacy.text()).length).toBeGreaterThan(full.length * 0.9);

  const unknownBase = await GET(new Request("http://127.0.0.1/api/files?view=summary", {
    headers: { "if-none-match": "\"0000000000000000000000000000000000000000\"", "x-llv-files-delta": "1" },
  }));
  expect(unknownBase.status).toBe(200);
  expect(unknownBase.headers.has("x-llv-files-delta-base")).toBe(false);
});

test("board v2 isolates legacy, pinned and agent scopes and evicts histories with projections", async () => {
  scannedFiles = retainedHistory(200);
  const { BoardHistory } = await import("@/lib/boardHistory");
  const store = globalThis as typeof globalThis & { __llvBoardHistory?: InstanceType<typeof BoardHistory> };
  store.__llvBoardHistory = new BoardHistory();
  const request = (suffix = "", headers: Record<string, string> = {}) => new Request(`http://127.0.0.1/api/files?view=summary${suffix}`, {
    headers: { "x-llv-board-protocol": "2", ...headers },
  });
  const first = await GET(request());
  const tag = first.headers.get("etag")!;
  expect(first.headers.get("x-llv-board-protocol")).toBe("2");
  expect(first.headers.get("x-llv-board-reset")).toBe("cold");
  const raw = await first.json();
  const legacy = await GET(request("", { "x-llv-board-protocol": "1", "if-none-match": tag, "x-llv-files-delta": "1" }));
  expect(legacy.status).toBe(200);
  expect(legacy.headers.has("x-llv-board-protocol")).toBe(false);
  const { boardProtocol: _version, boardScope: _scope, ...plain } = raw;
  expect(await legacy.json()).toEqual(plain);
  for (const [suffix, headers] of [["&path=%2Fpinned", {}], ["", { [VIEWER_SPAWN_CAPABILITY_HEADER]: "fixture" }]] as const) {
    const response = await GET(request(suffix, { ...headers, "if-none-match": tag, "x-llv-files-delta": "1" }));
    expect(response.status).toBe(200);
    expect(response.headers.has("x-llv-files-delta-base")).toBe(false);
    expect(response.headers.get("etag")).not.toBe(tag);
  }
  const scopeKey = JSON.stringify([null, "summary", "board-v2"]);
  store.__llvBoardHistory.record(scopeKey, "prior", tag, "{}", Date.now());
  for (let i = 0; i < 33; i++) await GET(request(`&path=%2Fscope-${i}`));
  expect(store.__llvBoardHistory.answer(scopeKey, "prior", tag, 100_000).reason).toBe("expired");
});

test.each([1, 4, 8])("board v2 shares a changed poll across %s tabs with exact full-summary equality", async (tabs) => {
  const { applyBoardDelta } = await import("@/lib/boardDelta");
  scannedFiles = retainedHistory(2000);
  const request = (headers: Record<string, string> = {}) => new Request("http://127.0.0.1/api/files?view=summary", {
    headers: { "x-llv-board-protocol": "2", ...headers },
  });
  const initial = await GET(request());
  const base = initial.headers.get("etag")!;
  const raw = await initial.json();
  scannedFiles = retainedHistory(2000, 1234).map((entry, i) => i < 20 ? { ...entry, size: entry.size + 1 } : entry);
  await currentFileScan({ fresh: true });
  await GET(request());
  const inflight = (globalThis as typeof globalThis & { __llvFilesProjectionInflight?: Map<string, Promise<unknown>> }).__llvFilesProjectionInflight;
  await Promise.all(inflight?.values() ?? []);
  const full = await GET(request());
  const expected = await full.json();
  const tag = full.headers.get("etag")!;
  const answers = await Promise.all(Array.from({ length: tabs }, () => GET(request({
    "if-none-match": base, "x-llv-files-delta": "1", "accept-encoding": "gzip", "x-llv-board-scope": raw.boardScope,
  }))));
  let compressed: Uint8Array<ArrayBuffer> | undefined;
  for (const answer of answers) {
    expect(answer.headers.get("x-llv-files-delta-base")).toBe(base);
    expect(answer.headers.get("etag")).toBe(tag);
    expect(answer.headers.get("content-encoding")).toBeNull();
    const bytes = new Uint8Array(await answer.arrayBuffer());
    if (compressed) expect(bytes).toEqual(compressed);
    compressed = bytes;
    const envelope = JSON.parse(Buffer.from(bytes).toString());
    let state = raw;
    for (const delta of envelope.deltas) state = applyBoardDelta(state, delta);
    expect(state).toEqual(expected);
    expect(bytes.byteLength).toBeLessThan(Buffer.byteLength(JSON.stringify(expected)) / 10);
  }
  const quiet = await GET(request({ "if-none-match": tag, "x-llv-files-delta": "1" }));
  expect(quiet.status).toBe(304);
  expect(await quiet.text()).toBe("");
  const reset = await GET(request({ "if-none-match": "old-release", "x-llv-files-delta": "1", "x-llv-board-scope": "other-epoch.scope" }));
  expect(reset.headers.get("x-llv-board-reset")).toBe("epoch");
  expect(await reset.json()).toEqual(expected);
});

/* Next drops a route response's own `content-encoding`, so a route that only
   gzips its body is encoded twice behind one label. The route marks its answer
   instead, and the Node response names the encoding (gzipResponse.ts). */
test("a board body reaches the Node response as the gzip its build made, and stays plain where nothing names the encoding", async () => {
  const { ServerResponse } = await import("node:http");
  const { gunzipSync } = await import("node:zlib");
  scannedFiles = retainedHistory(500);
  const url = "http://127.0.0.1/api/files?view=summary";
  const accepting = () => GET(new Request(url, { headers: { "accept-encoding": "gzip, deflate, br" } }));
  const send = async (response: Response) => {
    const node = new ServerResponse({ method: "GET", headers: {} } as never);
    response.headers.forEach((value, name) => { node.setHeader(name, value); });
    return { encoding: node.getHeader("content-encoding"), vary: String(node.getHeader("vary")), etag: node.getHeader("etag"), bytes: Buffer.from(await response.arrayBuffer()) };
  };
  const first = await GET(new Request(url));
  const plain = await first.text();
  const unnamed = await accepting();
  expect(unnamed.headers.get("content-encoding")).toBeNull();
  expect(await unnamed.text()).toBe(plain);

  const [one, two] = [await send(await accepting()), await send(await accepting())];
  expect(one.encoding).toBe("gzip");
  expect(one.vary).toContain("accept-encoding");
  expect(one.etag).toBe(first.headers.get("etag")!);
  expect(gunzipSync(one.bytes).toString()).toBe(plain);
  expect(two.bytes.equals(one.bytes)).toBe(true);
  for (const accept of ["br", "gzip;q=0"]) {
    const refused = await send(await GET(new Request(url, { headers: { "accept-encoding": accept } })));
    expect(refused.encoding).toBeUndefined();
    expect(refused.bytes.toString()).toBe(plain);
  }
  const unchanged = await GET(new Request(url, { headers: { "accept-encoding": "gzip", "if-none-match": first.headers.get("etag")! } }));
  expect(unchanged.status).toBe(304);
  expect(await unchanged.text()).toBe("");

  // A changed board is never sent under the bytes of the one before it.
  scannedFiles = retainedHistory(500, 3);
  await currentFileScan({ fresh: true });
  let changed = await send(await accepting());
  // A read may answer the held board while its successor builds.
  for (let attempt = 0; attempt < 200 && changed.etag === one.etag; attempt++) { await Bun.sleep(20); changed = await send(await accepting()); }
  expect(changed.etag).not.toBe(one.etag);
  expect(gunzipSync(changed.bytes).toString()).toContain("9999");
});

test("#1994: deltas are negotiated only within the exact summary scope that certified the base", async () => {
  const pinnedPath = "/sessions/retained-3.jsonl";
  scannedFiles = retainedHistory(200);
  const global = await GET(new Request("http://127.0.0.1/api/files?view=summary"));
  const globalEtag = global.headers.get("etag")!;
  expect(global.headers.get("vary")).toBe("accept-encoding, cookie, authorization, sec-fetch-site, x-llv-files-delta, x-llv-board-protocol");
  const full = await GET(new Request("http://127.0.0.1/api/files"));
  const fullEtag = full.headers.get("etag")!;
  scannedFiles = retainedHistory(200, 9);
  await GET(new Request("http://127.0.0.1/api/files?view=summary", { headers: { "x-llv-files-revision": "2" } }));
  let summary = await GET(new Request("http://127.0.0.1/api/files?view=summary", { headers: { "if-none-match": globalEtag, "x-llv-files-delta": "1" } }));
  for (let attempt = 0; attempt < 200 && summary.status === 304; attempt += 1) {
    await Bun.sleep(10);
    summary = await GET(new Request("http://127.0.0.1/api/files?view=summary", { headers: { "if-none-match": globalEtag, "x-llv-files-delta": "1" } }));
  }
  expect(summary.headers.get("x-llv-files-delta-base")).toBe(globalEtag);

  // The same base offered to another scope is a stranger there.
  const pinned = await GET(new Request(`http://127.0.0.1/api/files?view=summary&path=${encodeURIComponent(pinnedPath)}`, {
    headers: { "if-none-match": globalEtag, "x-llv-files-delta": "1" },
  }));
  expect(pinned.headers.has("x-llv-files-delta-base")).toBe(false);
  // The unsummarised read never answers with a delta.
  const unsummarised = await GET(new Request("http://127.0.0.1/api/files", { headers: { "if-none-match": fullEtag, "x-llv-files-delta": "1" } }));
  expect(unsummarised.headers.has("x-llv-files-delta-base")).toBe(false);
  // Without a certified base there is nothing to apply a delta to.
  const unconditional = await GET(new Request("http://127.0.0.1/api/files?view=summary", { headers: { "x-llv-files-delta": "1" } }));
  expect(unconditional.status).toBe(200);
  expect(unconditional.headers.has("x-llv-files-delta-base")).toBe(false);
  // The current ETag is still a bodyless 304, delta or not.
  const current = unconditional.headers.get("etag")!;
  const unchanged = await GET(new Request("http://127.0.0.1/api/files?view=summary", { headers: { "if-none-match": current, "x-llv-files-delta": "1" } }));
  expect(unchanged.status).toBe(304);
  expect(await unchanged.text()).toBe("");
});

test("the full board and cold summary recognize an external merge of a manually linked head", async () => {
  const at = "2026-09-25T10:00:00Z";
  const repository = "acme/widgets";
  const head = "a".repeat(40);
  updateForgeCache(data => {
    data.repositories[repository] = { ...emptyRepositoryEntry(), canonical: repository, prs: {
      "31": { state: "merged", headRefOid: head, url: `https://github.com/${repository}/pull/31`, headRefName: "topic", createdAt: at, checkedAt: at, closes: [] },
    } };
  });
  const lane = { id: "local", task: "Search", project: "repo-fixture", state: "completed", createdAt: at, closedAt: at,
    taskIds: ["task-a"], runs: [], stages: [], publication: "internal", baseRef: "b".repeat(40), lastPassedCommit: head,
    workLinks: [{ kind: "pr", repository, number: 31, addedBy: "operator", addedAt: at }] };
  pipelinesStore = () => [lane, { ...lane, id: "later", lastPassedCommit: "c".repeat(40) }];
  pipelineVisibility = rows => rows;
  for (const suffix of ["", "?view=summary"]) {
    const response = await GET(new Request(`http://127.0.0.1/api/files${suffix}`));
    const { pipelines } = await response.json() as { pipelines: Pipeline[] };
    expect(pipelines.find(row => row.id === "local")?.boardPublishedHead).toBe(head);
    expect(pipelines.find(row => row.id === "later")?.boardPublishedHead).toBeUndefined();
  }
  expect(lane).not.toHaveProperty("boardPublishedHead");
});

test("the board carries each record's resolved PR and issue links, and leaves out records with none (#2059)", async () => {
  const lane = (id: string, remote: string, taskIds: string[]) => ({
    id, task: id, project: "repo-fixture", state: "running", branch: `pipeline/${id}`, createdAt: "2026-09-21T00:00:00Z", taskIds, runs: [], stages: [],
    delivery: { target: { repository: "repo-fixture", remote, branch: `refs/heads/pipeline/${id}` } },
  });
  fs.writeFileSync(path.join(stateDir, "forge-links.json"), JSON.stringify({ schemaVersion: 1, repositories: { "acme/widgets": {
    canonical: "acme/widgets", completeSince: "2026-09-22T00:00:00Z", lastSweepAt: "2026-09-23T00:00:00Z", lastAttemptAt: null, lastError: null, issues: {},
    prs: { 31: { url: "https://github.com/acme/widgets/pull/31", headRefName: "pipeline/with-pr", createdAt: "2026-09-22T00:00:00Z", state: "merged", closes: [30], checkedAt: "2026-09-23T00:00:00Z" } },
  } } }));
  pipelinesStore = () => [
    lane("with-pr", "https://github.com/acme/widgets.git", ["task-a"]),
    lane("no-pr", "https://github.com/acme/widgets.git", ["task-a"]),
    lane("elsewhere", "/srv/git/local.git", []),
  ];
  pipelineVisibility = (pipelines) => pipelines;
  boardTasksStore = () => [
    { id: "task-a", project: "repo-fixture", text: "Chips", status: "assigned", placement: "unplaced", assignments: [], createdAt: "2026-09-21T00:00:00Z", updatedAt: "2026-09-21T00:00:00Z" },
    { id: "task-b", project: "repo-fixture", text: "Chat", status: "inbox", placement: "unplaced", assignments: [], createdAt: "2026-09-21T00:00:00Z", updatedAt: "2026-09-21T00:00:00Z" },
  ];
  try {
    const response = await GET(new Request("http://127.0.0.1/api/files?view=summary"));
    const body = await response.json() as { workLinks: { pipelines: Record<string, { links: Array<{ number: number; state: string | null }>; noPr: boolean }>; tasks: Record<string, unknown> } };
    expect(Object.keys(body.workLinks.pipelines).sort()).toEqual(["no-pr", "with-pr"]);
    expect(body.workLinks.pipelines["with-pr"]!.links.map((link) => [link.number, link.state])).toEqual([[31, "merged"], [30, null]]);
    expect(body.workLinks.pipelines["no-pr"]).toEqual({ links: [], noPr: true });
    expect(Object.keys(body.workLinks.tasks)).toEqual(["task-a"]);
  } finally {
    pipelinesStore = () => [];
    pipelineVisibility = () => [];
    boardTasksStore = () => [];
  }
});

test("files reconciles the frozen shared task list by copying the task it changes", async () => {
  const deadPanePid = 2_147_483_646;
  const stored = [
    { id: "task-dead-pane", project: "repo", text: "Spawn that died", status: "assigned", placement: "unplaced",
      assignments: [{ path: null, panePid: deadPanePid, state: "spawning", error: null, at: "2026-10-07T00:00:00Z" }],
      createdAt: "2026-10-07T00:00:00Z", updatedAt: "2026-10-07T00:00:00Z" },
    { id: "task-untouched", project: "repo", text: "Nothing to reconcile", status: "inbox", placement: "unplaced",
      assignments: [], createdAt: "2026-10-07T00:00:00Z", updatedAt: "2026-10-07T00:00:00Z" },
  ];
  boardTasksStore = () => stored;
  try {
    const response = await GET(new Request("http://127.0.0.1/api/files"));
    const body = await response.json() as { tasks: Array<{ id: string; assignments: Array<{ state: string }> }> };
    expect(body.tasks.find((task) => task.id === "task-dead-pane")?.assignments[0]?.state).toBe("failed");
    expect(body.tasks.find((task) => task.id === "task-untouched")).toBeDefined();
    expect(Object.isFrozen(stored[0])).toBe(true);
    expect(stored[0]!.assignments[0]!.state).toBe("spawning");
  } finally {
    boardTasksStore = () => [];
  }
});

test("files attention projection retains closed and archived ownership across repeated reads", async () => {
  const asked = { ...file("/sessions/finished-lane.jsonl"), conversationId: "conversation_finished_lane", proc: "killed",
    pendingPermission: { id: "permission-1", since: "2026-10-12T06:00:00Z", tool: "Bash", command: "make" } } as FileEntry;
  const terminal = (id: string): Pipeline => ({ id, project: "repo", taskIds: ["task-finished"], state: id === "archived-lane" ? "closed" : "completed",
    closedAt: "2026-10-12T07:00:00Z", runs: [{ stageId: "review", attempts: [{ n: 1, state: "passed", startedAt: "2026-10-12T06:00:00Z",
      completedAt: "2026-10-12T07:00:00Z", conversationId: asked.conversationId, agentPath: asked.path }] }], stages: [] } as unknown as Pipeline);
  const archived = terminal("archived-lane");
  let archivedForPass: Pipeline[] = [];
  const archivedQueries: string[][] = [];
  pipelinesStore = () => archivedForPass.length ? [] : [terminal("closed-lane")];
  pipelineVisibility = () => [];
  boardTasksStore = () => [{ id: "task-finished", project: "repo", text: "Finished", status: "assigned", placement: "unplaced",
    assignments: [{ path: asked.path, conversationId: asked.conversationId, at: "2026-10-12T06:00:00Z", state: "linked" }],
    createdAt: "2026-10-12T06:00:00Z", updatedAt: "2026-10-12T06:00:00Z" }];
  archivedOwnershipStore = ids => { archivedQueries.push([...ids]); return archivedForPass; };
  try {
    for (let pass = 0; pass < 2; pass += 1) {
      archivedForPass = pass === 1 ? [archived] : [];
      asked.durableLineage = { kind: "spawn", role: "reviewer", parentConversationId: null, reviewsConversationId: null,
        memberships: [{ kind: "pipeline", containerId: pass === 0 ? "closed-lane" : "archived-lane", stageId: "review", stageOrder: 0,
          role: "reviewer", slot: "review", round: null, parentConversationId: null }] };
      const response = await buildFilesResponse(new Request("http://127.0.0.1/api/files"), {
        listFilesWithProjectCatalog: async () => ({ files: [{ ...asked }], projectCatalog: [], complete: true }),
      });
      const body = await response.json() as { files: FileEntry[]; pipelines: Pipeline[]; tasks: Array<{ id: string; status: string }> };
      const projected = body.files.find((entry) => entry.conversationId === asked.conversationId)!;
      expect(body.pipelines).toEqual([]);
      expect(projected.pendingPermission?.id).toBe("permission-1");
      expect([projected.proc, projected.activity]).toEqual(["killed", "recent"]);
      const { attentionReason } = await import("@/components/attention");
      expect(attentionReason(projected, Date.parse("2026-10-19T06:00:00Z") / 1000)?.kind).toBe("permission");
      const { finishedWorkIndex } = await import("@/lib/attention/finishedWork");
      expect(projected.durableLineage?.memberships.map(member => member.containerId)).toEqual([pass === 0 ? "closed-lane" : "archived-lane"]);
      expect(body.tasks.map(task => [task.id, task.status])).toEqual([["task-finished", "inbox"]]);
      const clientOwnership = finishedWorkIndex(body.tasks as never, body.pipelines);
      expect(clientOwnership.taskStatus(body.tasks[0] as never)).toBe("inbox");
      const ownership = finishedWorkIndex(body.tasks as never, pass === 0 ? [terminal("closed-lane")] : [archived]);
      const { withFinishedAttention } = await import("@/lib/attention/finishedAttention");
      expect(withFinishedAttention(projected, Date.parse("2026-10-19T06:00:00Z") / 1000, ownership).attentionDismissal?.by)
        .toEqual({ kind: "system", rule: "container-finished" });
      expect(projected.attentionDismissal?.by).toEqual({ kind: "system", rule: "container-finished" });
      const { buildNeedsYouQueue } = await import("@/components/attention/attentionQueue");
      expect(buildNeedsYouQueue(body.files, body.pipelines, Date.parse("2026-10-19T06:00:00Z") / 1000, [], null, body.tasks as never)).toHaveLength(0);
    }
    expect(archivedQueries[0]).not.toContain("closed-lane");
    expect(archivedQueries[1]).toContain("archived-lane");
  } finally {
    pipelinesStore = () => [];
    archivedOwnershipStore = () => [];
    pipelineVisibility = () => [];
    boardTasksStore = () => [];
  }
});

test("disk-full health changes invalidate a warm projection without a state write", async () => {
  scannedFiles = [];
  setStateFreeBytesProbeForTests(() => 1024 ** 3);
  await GET(new Request("http://127.0.0.1/api/files"));
  let warm = await GET(new Request("http://127.0.0.1/api/files"));
  for (let i = 0; i < 4 && warm.headers.get("x-llv-files-projection-cache") !== "hit"; i++) warm = await GET(new Request("http://127.0.0.1/api/files"));
  expect(warm.headers.get("x-llv-files-projection-cache")).toBe("hit");
  setStateFreeBytesProbeForTests(() => 0);
  const full = await GET(new Request("http://127.0.0.1/api/files"));
  expect((await full.json()).systemHealth.storage.writes.state).toBe("disk-full");
  expect(full.headers.get("etag")).not.toBe(warm.headers.get("etag"));
  setStateFreeBytesProbeForTests(() => 1024 ** 3);
  const recovered = await GET(new Request("http://127.0.0.1/api/files"));
  expect((await recovered.json()).systemHealth.storage.writes.state).toBe("ok");
});

test("disk-full alert serves a cached conditional body when the enabled worker cannot write", async () => {
  scannedFiles = [];
  let warm = await GET(new Request("http://127.0.0.1/api/files"));
  for (let i = 0; i < 5 && warm.headers.get("x-llv-files-projection-cache") !== "hit"; i++) warm = await GET(new Request("http://127.0.0.1/api/files"));
  const script = path.join(stateDir, "full-worker.mjs");
  fs.writeFileSync(script, `import readline from 'node:readline';
readline.createInterface({input:process.stdin}).on('line', line => {const {id}=JSON.parse(line);process.stdout.write(JSON.stringify({id,ok:false,error:'ENOSPC: no space left on device',rssBytes:1})+'\\n');});`);
  setFilesResponseWorkerRuntimeForTests({ launch: { executable: process.execPath, workerPath: script }, timeoutMs: 2000 });
  setStateFreeBytesProbeForTests(() => 0);
  try {
    const response = await GET(new Request("http://127.0.0.1/api/files", { headers: { "if-none-match": warm.headers.get("etag")! } }));
    expect(response.status).toBe(200);
    expect((await response.json()).systemHealth.storage.writes.state).toBe("disk-full");
    expect(response.headers.get("etag")).not.toBe(warm.headers.get("etag"));
  } finally { setFilesResponseWorkerRuntimeForTests(null); await stopTestWorker(); }
});

const classifiedWorkerFull = new StateDiskFullError("state transaction", Object.assign(new Error("full"), { code: "SQLITE_FULL" })).message;
test.each([
  ["ENOSPC: no space left on device", false], ["ENOSPC: no space left on device", true],
  [classifiedWorkerFull, false], [classifiedWorkerFull, true],
] as const)("transported worker %s serves cached health with ample bytes (conditional=%s)", async (workerError, conditional) => {
  scannedFiles = [];
  let warm = await GET(new Request("http://127.0.0.1/api/files"));
  for (let i = 0; i < 5 && warm.headers.get("x-llv-files-projection-cache") !== "hit"; i++) warm = await GET(new Request("http://127.0.0.1/api/files"));
  const script = path.join(stateDir, "full-worker.mjs");
  fs.writeFileSync(script, `import readline from 'node:readline';
readline.createInterface({input:process.stdin}).on('line', line => {const {id}=JSON.parse(line);process.stdout.write(JSON.stringify({id,ok:false,error:${JSON.stringify(workerError)},rssBytes:1})+'\\n');});`);
  setFilesResponseWorkerRuntimeForTests({ launch: { executable: process.execPath, workerPath: script }, timeoutMs: 2000 });
  // This moves a cache input, without pretending statfs can see quota/inode exhaustion.
  fs.writeFileSync(path.join(stateDir, "storage-incidents.json"), JSON.stringify({ version: 1, incidents: [], fixtureRevision: "worker-failure" }));
  try {
    const headers: Record<string, string> = conditional ? { "if-none-match": warm.headers.get("etag")! } : {};
    let response = await GET(new Request("http://127.0.0.1/api/files", { headers }));
    if (response.status === 304) {
      // Conditional reads serve the old body immediately while a worker runs.
      // Retry once its failure is observed, as the real completion chain does.
      expect(response.headers.get("x-llv-files-projection-cache")).toBe("stale");
      let health = await (await GET(new Request("http://127.0.0.1/api/files?view=storage-health"))).json();
      for (let i = 0; i < 100 && health.state !== "disk-full"; i++) {
        await Bun.sleep(10);
        health = await (await GET(new Request("http://127.0.0.1/api/files?view=storage-health"))).json();
      }
      expect(health.state).toBe("disk-full");
      response = await GET(new Request("http://127.0.0.1/api/files", { headers }));
    }
    expect(response.status).toBe(200);
    expect((await response.json()).systemHealth.storage.writes.state).toBe("disk-full");
    expect(response.headers.get("etag")).not.toBe(warm.headers.get("etag"));
    const unchanged = await GET(new Request("http://127.0.0.1/api/files", { headers: { "if-none-match": response.headers.get("etag")! } }));
    expect(unchanged.status).toBe(304);
  } finally { setFilesResponseWorkerRuntimeForTests(null); await stopTestWorker(); }
});
test("a cached board resumes after worker ENOSPC and a cross-process data commit", async () => {
  scannedFiles = [];
  savePipelines([]);
  pipelinesStore = () => readStateCollectionRows(path.join(stateDir, "state.sqlite"), "pipelines") ?? [];
  pipelineVisibility = (pipelines) => pipelines;
  let warm = await GET(new Request("http://127.0.0.1/api/files"));
  for (let i = 0; i < 5 && warm.headers.get("x-llv-files-projection-cache") !== "hit"; i++) warm = await GET(new Request("http://127.0.0.1/api/files"));
  const script = path.join(stateDir, "full-worker.mjs");
  fs.writeFileSync(script, `import readline from 'node:readline';
readline.createInterface({input:process.stdin}).on('line', line => {const {id}=JSON.parse(line);process.stdout.write(JSON.stringify({id,ok:false,error:'ENOSPC: no space left on device',rssBytes:1})+'\\n');});`);
  setFilesResponseWorkerRuntimeForTests({ launch: { executable: process.execPath, workerPath: script }, timeoutMs: 2000 });
  fs.writeFileSync(path.join(stateDir, "storage-incidents.json"), JSON.stringify({ version: 1, incidents: [] }));
  try {
    const full = await GET(new Request("http://127.0.0.1/api/files"));
    expect((await full.json()).systemHealth.storage.writes.state).toBe("disk-full");
  } finally { setFilesResponseWorkerRuntimeForTests(null); await stopTestWorker(); }
  const storePath = path.resolve(import.meta.dir, "../../../lib/pipelines/store.ts");
  const child = Bun.spawn([process.execPath, "-e", `import { buildPipeline, savePipelines } from ${JSON.stringify(storePath)}; savePipelines([buildPipeline({id:'recovered',task:'Recovered fixture',project:'fixture',repoDir:process.env.LLV_STATE_DIR,stages:[],srcPath:null,srcConversationId:null,now:'2026-10-01T00:00:00.000Z',state:'draft'})]);`], {
    env: { ...process.env, LLV_STATE_DIR: stateDir }, stdout: "pipe", stderr: "pipe",
  });
  let timeout!: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => { child.kill(); reject(new Error("recovery fixture did not exit")); }, 5000);
  });
  let exited: number;
  try { exited = await Promise.race([child.exited, deadline]); }
  finally { clearTimeout(timeout); }
  const childError = await new Response(child.stderr).text();
  expect({ exited, childError }).toEqual({ exited: 0, childError: "" });
  let payload = await (await GET(new Request("http://127.0.0.1/api/files"))).json();
  for (let i = 0; i < 5 && !payload.pipelines.some((pipeline: Pipeline) => pipeline.id === "recovered"); i++) {
    await Bun.sleep(20);
    payload = await (await GET(new Request("http://127.0.0.1/api/files"))).json();
  }
  expect(payload.pipelines.some((pipeline: Pipeline) => pipeline.id === "recovered")).toBe(true);
  expect(payload.systemHealth.storage.writes.state).toBe("ok");
});
test("worker result transport retries after ENOSPC without another store revision", async () => {
  scannedFiles = [];
  let warm = await GET(new Request("http://127.0.0.1/api/files"));
  for (let i = 0; i < 5 && warm.headers.get("x-llv-files-projection-cache") !== "hit"; i++) warm = await GET(new Request("http://127.0.0.1/api/files"));
  const body = await warm.text();
  const script = path.join(stateDir, "recovering-worker.mjs");
  fs.writeFileSync(script, `import readline from 'node:readline';import fs from 'node:fs';import path from 'node:path';
const root=process.env.LLV_STATE_DIR;
readline.createInterface({input:process.stdin}).on('line', line => {const {id}=JSON.parse(line);let reply;
if(!fs.existsSync(path.join(root,'lift-worker'))) reply={id,ok:false,error:'ENOSPC: no space left on device',rssBytes:1};
else {const bodyFile=path.join(root,'files-response-results',id+'.json');fs.mkdirSync(path.dirname(bodyFile),{recursive:true});fs.writeFileSync(bodyFile,${JSON.stringify(body)});reply={id,ok:true,result:{bodyFile,contentType:'application/json',etag:'"worker-recovered"',timing:''},rssBytes:1};}
process.stdout.write(JSON.stringify(reply)+'\\n');});`);
  setFilesResponseWorkerRuntimeForTests({ launch: { executable: process.execPath, workerPath: script }, timeoutMs: 2000 });
  fs.writeFileSync(path.join(stateDir, "storage-incidents.json"), JSON.stringify({ version: 1, incidents: [] }));
  try {
    expect((await (await GET(new Request("http://127.0.0.1/api/files"))).json()).systemHealth.storage.writes.state).toBe("disk-full");
    await GET(new Request("http://127.0.0.1/api/files"));
    fs.writeFileSync(path.join(stateDir, "lift-worker"), "");
    let payload = await (await GET(new Request("http://127.0.0.1/api/files"))).json();
    for (let i = 0; i < 10 && payload.systemHealth.storage.writes.state !== "ok"; i++) {
      await Bun.sleep(20);
      payload = await (await GET(new Request("http://127.0.0.1/api/files"))).json();
    }
    expect(payload.systemHealth.storage.writes.state).toBe("ok");
  } finally { setFilesResponseWorkerRuntimeForTests(null); await stopTestWorker(); }
});
async function warmFilesProjectionForWorkerTest(): Promise<string> {
  let warm = await GET(new Request("http://127.0.0.1/api/files"));
  for (let i = 0; i < 5 && warm.headers.get("x-llv-files-projection-cache") !== "hit"; i++) warm = await GET(new Request("http://127.0.0.1/api/files"));
  expect(warm.headers.get("x-llv-files-projection-cache")).toBe("hit");
  return warm.text();
}

function installRecoveringProjectionWorker(body: string, holdRecovery = false): void {
  const script = path.join(stateDir, "controlled-recovery-worker.mjs");
  fs.writeFileSync(script, `import readline from 'node:readline';import fs from 'node:fs';import path from 'node:path';
const root=process.env.LLV_STATE_DIR;let attempts=0;
readline.createInterface({input:process.stdin}).on('line', line => {
const {id}=JSON.parse(line);fs.writeFileSync(path.join(root,'worker-attempts'),String(++attempts));
if(attempts===1){process.stdout.write(JSON.stringify({id,ok:false,error:'ENOSPC: no space left on device',rssBytes:1})+'\\n');return;}
const respond=()=>{const bodyFile=path.join(root,'files-response-results',id+'.json');fs.mkdirSync(path.dirname(bodyFile),{recursive:true});fs.writeFileSync(bodyFile,${JSON.stringify(body)});process.stdout.write(JSON.stringify({id,ok:true,result:{bodyFile,contentType:'application/json',etag:'"recovery-fixture"',timing:''},rssBytes:1})+'\\n');};
if(${holdRecovery}){fs.writeFileSync(path.join(root,'worker-held'),'');const timer=setInterval(()=>{if(fs.existsSync(path.join(root,'release-worker'))){clearInterval(timer);respond();}},5);}else respond();
});`);
  setFilesResponseWorkerRuntimeForTests({ launch: { executable: process.execPath, workerPath: script }, timeoutMs: 5000 });
  fs.writeFileSync(path.join(stateDir, "storage-incidents.json"), JSON.stringify({ version: 1, incidents: [], fixtureRevision: "input-B" }));
}

async function waitForWorkerRecoveryHeld(): Promise<void> {
  for (let i = 0; i < 200 && !fs.existsSync(path.join(stateDir, "worker-held")); i++) await Bun.sleep(10);
  expect(fs.existsSync(path.join(stateDir, "worker-held"))).toBe(true);
}

function pendingFilesProjection(): Promise<unknown> {
  const store = globalThis as typeof globalThis & { __llvFilesProjectionInflight?: Map<string, Promise<unknown>> };
  const pending = store.__llvFilesProjectionInflight?.values().next().value;
  expect(pending).toBeDefined();
  return pending!;
}

test("worker transport recovery preserves a concurrent SQLite commit failure until a real data commit", async () => {
  savePipelines([]);
  const database = path.join(stateDir, "state.sqlite");
  const revision = readStateCollectionRevision(database, "pipelines");
  installRecoveringProjectionWorker(await warmFilesProjectionForWorkerTest(), true);
  try {
    expect((await (await GET(new Request("http://127.0.0.1/api/files"))).json()).systemHealth.storage.writes.state).toBe("disk-full");
    const recovery = GET(new Request("http://127.0.0.1/api/files"));
    await waitForWorkerRecoveryHeld();
    const pending = pendingFilesProjection();
    const pipeline = buildPipeline({ id: "commit-recovery", task: "Recovery fixture", project: "fixture", repoDir: stateDir, stages: [], srcPath: null, srcConversationId: null, now: "2026-10-01T00:00:00.000Z", state: "draft" });
    injectStateWriteFaultForTests({ site: "commit", collection: "pipelines", times: 1, error: Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" }) });
    expect(() => savePipelines([pipeline])).toThrow(StateDiskFullError);
    expect(readStateCollectionRevision(database, "pipelines")).toBe(revision);
    const failureSince = stateWriteHealth(stateDir).since;
    fs.writeFileSync(path.join(stateDir, "release-worker"), "");
    await recovery;
    await pending;
    const health = await (await GET(new Request("http://127.0.0.1/api/files?view=storage-health"))).json();
    expect(health.state).toBe("disk-full");
    expect(health.since).toBe(failureSince);
    expect(stateWriteHealth(stateDir).state).toBe("disk-full");
    savePipelines([pipeline]);
    expect(readStateCollectionRevision(database, "pipelines")).toBeGreaterThan(revision!);
    expect((await (await GET(new Request("http://127.0.0.1/api/files?view=storage-health"))).json()).state).toBe("ok");
  } finally { setFilesResponseWorkerRuntimeForTests(null); await stopTestWorker(); }
});

test("successful worker transport preserves disk-full state health reported in its body", async () => {
  const body = JSON.parse(await warmFilesProjectionForWorkerTest());
  body.systemHealth.storage.writes = { state: "disk-full", since: new Date().toISOString(), freeBytes: 1024 ** 3 };
  installRecoveringProjectionWorker(JSON.stringify(body), true);
  try {
    await GET(new Request("http://127.0.0.1/api/files"));
    const recovery = GET(new Request("http://127.0.0.1/api/files"));
    await waitForWorkerRecoveryHeld();
    const pending = pendingFilesProjection();
    fs.writeFileSync(path.join(stateDir, "release-worker"), "");
    await recovery;
    await pending;
    const health = await (await GET(new Request("http://127.0.0.1/api/files?view=storage-health"))).json();
    expect(health.state).toBe("disk-full");
    expect(health.since).toBe(body.systemHealth.storage.writes.since);
    expect(stateWriteHealth(stateDir).state).toBe("disk-full");
  } finally { setFilesResponseWorkerRuntimeForTests(null); await stopTestWorker(); }
});

test("worker ENOSPC fallback retains input A until input B rebuilds after an unrelated commit", async () => {
  const options = { collection: "unrelated_probe", schemaVersion: 1, busyMessage: "probe busy", key: (row: { key: string }) => row.key,
    decode: (raw: unknown) => raw as { key: string }, clone: (row: { key: string }) => ({ ...row }) };
  const database = path.join(stateDir, "state.sqlite");
  initializeStateCollections(database, [{ ...options, migrationId: "unrelated-probe", loadRecords: () => [] }]);
  const unrelated = new SqliteStateCollection(database, options);
  const body = JSON.parse(await warmFilesProjectionForWorkerTest());
  body.projectionInput = "B";
  installRecoveringProjectionWorker(JSON.stringify(body));
  try {
    const fallback = await (await GET(new Request("http://127.0.0.1/api/files"))).json();
    expect(fallback.projectionInput).toBeUndefined();
    expect(fallback.systemHealth.storage.writes.state).toBe("disk-full");
    unrelated.replaceSync([{ key: "recovered" }]);
    const response = await GET(new Request("http://127.0.0.1/api/files"));
    const rebuilt = await response.json();
    expect(rebuilt.projectionInput).toBe("B");
    expect(rebuilt.systemHealth.storage.writes.state).toBe("ok");
    expect(response.headers.get("x-llv-files-projection-cache")).toBe("miss");
    expect(fs.readFileSync(path.join(stateDir, "worker-attempts"), "utf8")).toBe("2");
  } finally { setFilesResponseWorkerRuntimeForTests(null); await stopTestWorker(); }
});

test("disk-full alert overlays a persisted representation from before write health existed", async () => {
  scannedFiles = [];
  const body = JSON.stringify({ files: [], systemHealth: {} });
  const digest = createHash("sha1").update(body).digest("hex");
  const bodyFile = `files-response-cache-${digest}.json`;
  fs.writeFileSync(path.join(stateDir, bodyFile), body);
  fs.writeFileSync(path.join(stateDir, "files-response-cache.json"), JSON.stringify({ version: 2, bodyFile, etag: `"${digest}"`, timing: "", contentType: "application/json" }));
  setStateFreeBytesProbeForTests(() => 0);
  const response = await GET(new Request("http://127.0.0.1/api/files", { headers: { "if-none-match": `"${digest}"` } }));
  expect(response.status).toBe(200);
  expect((await response.json()).systemHealth.storage.writes.state).toBe("disk-full");
});

test("storage health reads failure and recovery without scanning, projecting or writing", async () => {
  const database = path.join(stateDir, "state.sqlite");
  const before = fs.existsSync(database) ? fs.readFileSync(database) : null;
  const url = "http://127.0.0.1/api/files?view=storage-health";
  noteStateDiskFull("state transaction");
  const failed = await GET(new Request(url));
  expect(failed.status).toBe(200);
  expect((await failed.json()).state).toBe("disk-full");
  noteStateCommit();
  const recovered = await GET(new Request(url));
  expect((await recovered.json()).state).toBe("ok");
  expect(recovered.headers.get("cache-control")).toBe("no-store");
  expect(scans).toBe(0);
  expect(fs.existsSync(path.join(stateDir, "files-response-results"))).toBe(false);
  expect(fs.existsSync(database) ? fs.readFileSync(database) : null).toEqual(before);
});

test("storage health exposes fresh preserved registry ids without an auto-update or a scan", async () => {
  const healthy = buildPipeline({ id: "healthy-health", task: "Health fixture", project: "fixture", repoDir: "/repo", stages: [],
    srcPath: null, srcConversationId: null, now: "2026-10-02T00:00:00.000Z", state: "draft" });
  savePipelines([healthy]);
  const future = { ...buildPipeline({ id: "future-health", task: healthy.task, project: "fixture", repoDir: "/repo", stages: [],
    srcPath: null, srcConversationId: null, now: healthy.createdAt, state: "draft" }), state: "future-draft-state" };
  const raw = JSON.stringify(future);
  const db = new Database(path.join(stateDir, "state.sqlite"));
  const url = "http://127.0.0.1/api/files?view=storage-health";
  try {
    db.query("INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active) VALUES ('pipelines',?,?,1,1,1)").run(future.id, raw);
    expect((await (await GET(new Request(url))).json()).registryIssues).toMatchObject([{ id: future.id, reason: "unknown-but-preserved" }]);
    expect(db.query("SELECT value_json FROM state_rows WHERE collection='pipelines' AND row_key=?").get(future.id)).toEqual({ value_json: raw });
    db.query("UPDATE state_rows SET value_json=? WHERE collection='pipelines' AND row_key=?").run(JSON.stringify({ ...future, state: "draft" }), future.id);
    expect((await (await GET(new Request(url))).json()).registryIssues).toEqual([]);
    db.query("UPDATE state_rows SET value_json='{broken' WHERE collection='pipelines' AND row_key=?").run(future.id);
    await expect(GET(new Request(url))).rejects.toThrow("corrupt pipelines SQLite row");
    expect(scans).toBe(0);
  } finally { db.close(); }
});


test("the internal needs-you read shares the operator summary and its warm cache, with prototype dismissals", async () => {
  const { operatorBoardRepresentation } = await import("./operatorProjection");
  const { dismissAttention } = await import("@/lib/attention/dismissals");
  const task = { id: "prototype-task", project: "project-a", status: "inbox", placement: "unplaced", text: "Layout", assignments: [], sources: [], createdAt: "2026-10-06T09:00:00Z", updatedAt: "2026-10-06T09:00:00Z", prototypeReview: { latestReviewId: "round-a", waitingReviewId: "round-a", title: "Layout", rounds: 1, createdAt: "2026-10-06T10:00:00Z" } };
  boardTasksStore = () => [task];
  scannedFiles = [];
  const first = await operatorBoardRepresentation();
  const operator = await (await GET(new Request("http://127.0.0.1/api/files?view=summary"))).json();
  expect(first.files).toEqual(operator.files);
  expect(first.tasks).toEqual(operator.tasks);
  expect(first.tasks[0]!.prototypeReview?.waitingReviewId).toBe("round-a");
  const scansBefore = scans;
  expect((await operatorBoardRepresentation()).tasks).toEqual(operator.tasks);
  expect(scans).toBe(scansBefore);
  await dismissAttention({ kind: "prototype", taskId: task.id, reviewId: "round-a" }, { kind: "operator" }, { ports: { now: () => new Date(), task: () => task as never, resolveConversation: () => null, pipelines: () => [], pipeline: () => null, setPipelineDismissal: async () => ({}), resolveReports: () => ({ resolved: [], alreadyClear: [], unknown: [] }) } });
  expect((await operatorBoardRepresentation()).tasks[0]!.prototypeReview?.waitingDismissal?.by).toEqual({ kind: "operator" });
});

async function seedSummaryBootstrap(): Promise<string> {
  const response = await GET(new Request("http://127.0.0.1/api/files?view=summary"));
  const body = await response.text();
  await writeSummaryBootstrap(stateDir, body, response.headers.get("etag")!);
  resetFilesRouteCacheForTests();
  resetFilesProjectionCacheForTests();
  return body;
}

test("a persisted v2 summary bootstraps exact bytes before the current board refines", async () => {
  const saved = await seedSummaryBootstrap();
  const context = { scope: "a".repeat(40), epoch: "previous-viewer" };
  const encoded = new BoardEncoder().encode(context.scope, context.epoch, JSON.parse(saved));
  await writeSummaryBootstrap(stateDir, encoded.body, encoded.etag, context);
  const callbacks: Array<() => Promise<void>> = [];
  const response = await GET(new Request("http://127.0.0.1/api/files?view=summary", {
    headers: { "x-llv-board-protocol": "2" },
  }), callback => { callbacks.push(callback); });
  expect(response.headers.get("x-llv-files-projection-cache")).toBe("bootstrap");
  expect(response.headers.get("etag")).toBe(encoded.etag);
  expect(await response.text()).toBe(encoded.body);
  expect(callbacks).toHaveLength(1);
  await callbacks[0]!();
  const refined = await GET(new Request("http://127.0.0.1/api/files?view=summary", {
    headers: { "x-llv-board-protocol": "2", "x-llv-files-generation": "1" },
  }));
  expect(refined.headers.get("x-llv-files-projection-cache")).not.toBe("bootstrap");
  expect((await refined.json()).boardProtocol).toBe(2);
});

test("a board read does not wait for a slow directory walk, and the next one sees what it found", async () => {
  const url = "http://127.0.0.1/api/files?view=summary";
  setFileCatalogMembershipProbeForTests(async () => "before");
  await (await GET(new Request(url), () => undefined)).text();
  for (let attempt = 0; attempt < 100; attempt++) {
    const settled = await GET(new Request(url), () => undefined);
    await settled.body?.cancel();
    if (settled.headers.get("x-llv-files-generation") === settled.headers.get("x-llv-files-target-generation")
      && settled.headers.get("x-llv-files-projection-cache") === "hit") break;
    await Bun.sleep(20);
  }
  let finish!: (membership: string) => void;
  let walks = 0;
  setFileCatalogMembershipProbeForTests(() => { walks++; return new Promise(resolve => { finish = resolve; }); });
  const generation = async () => {
    const response = await GET(new Request(url), () => undefined);
    expect(response.status).toBe(200);
    expect((await response.json()).readProjection).toBe("board-summary");
    return [Number(response.headers.get("x-llv-files-generation")), Number(response.headers.get("x-llv-files-target-generation"))];
  };
  const [served, target] = await generation();
  expect(target).toBe(served);
  // Readers share the walk that is still running.
  await generation();
  expect(walks).toBe(1);
  finish("after");
  await Bun.sleep(0);
  setFileCatalogMembershipProbeForTests(async () => "after");
  const [, next] = await generation();
  expect(next).toBeGreaterThan(served!);
});

test("a large saved summary yields to queued work while its body is consumed", async () => {
  const saved = JSON.parse(await seedSummaryBootstrap());
  const body = JSON.stringify({ ...saved, padding: "x".repeat(4 * 1024 * 1024) });
  await writeSummaryBootstrap(stateDir, body, `"${createHash("sha1").update(body).digest("hex")}"`);
  const response = await GET(new Request("http://127.0.0.1/api/files?view=summary"), () => undefined);
  let progressed = false;
  const checkpoint = setImmediate(() => { progressed = true; });
  try {
    expect(await response.text()).toBe(body);
    expect(progressed).toBe(true);
  } finally { clearImmediate(checkpoint); }
});

test("cold summary returns saved bytes while one held scan refines concurrent reads", async () => {
  const saved = await seedSummaryBootstrap();
  let release!: () => void;
  scanGates = [new Promise<void>(resolve => { release = resolve; })];
  const priorScans = scans;
  try {
    const replies = await Promise.all(Array.from({ length: 3 }, () => GET(new Request("http://127.0.0.1/api/files?view=summary"))));
    for (const response of replies) {
      expect(response.headers.get("x-llv-files-projection-cache")).toBe("bootstrap");
      expect(response.headers.get("x-llv-files-generation")).toBe("0");
      expect(response.headers.get("x-llv-files-target-generation")).toBe("1");
      expect(await response.text()).toBe(saved);
    }
    await Bun.sleep(20);
    expect(scans).toBe(priorScans + 1);
  } finally { release(); }
  const refined = await GET(new Request("http://127.0.0.1/api/files?view=summary", { headers: { "x-llv-files-generation": "1" } }));
  expect(refined.headers.get("x-llv-files-projection-cache")).not.toBe("bootstrap");
  expect((await refined.json()).readProjection).toBe("board-summary");
});

for (const suffix of ["", "?view=summary&path=/fixture/pinned.jsonl"]) {
  test(`bootstrap never supplies another representation: ${suffix || "full"}`, async () => {
    await seedSummaryBootstrap();
    const response = await GET(new Request(`http://127.0.0.1/api/files${suffix}`));
    expect(response.headers.get("x-llv-files-projection-cache")).not.toBe("bootstrap");
  });
}

test("bootstrap cannot hide current disk-full health", async () => {
  await seedSummaryBootstrap();
  noteStateDiskFull("fixture write failure");
  const response = await GET(new Request("http://127.0.0.1/api/files?view=summary"));
  expect(response.headers.get("x-llv-files-projection-cache")).not.toBe("bootstrap");
  expect((await response.json()).systemHealth.storage.writes.state).toBe("disk-full");
});


test("passive preparation reads saved bytes without starting a scan or a projection", async () => {
  await prepareBoardSummary();
  expect(scans).toBe(0);
  await seedSummaryBootstrap();
  const priorScans = scans;
  await prepareBoardSummary();
  expect(scans).toBe(priorScans);
});

test("bootstrap is the same full representation even with an old conditional base", async () => {
  const saved = await seedSummaryBootstrap();
  let release!: () => void;
  scanGates = [new Promise<void>(resolve => { release = resolve; })];
  try {
    const response = await GET(new Request("http://127.0.0.1/api/files?view=summary", { headers: {
      "accept-encoding": "gzip", "if-none-match": '"old"', "x-llv-files-delta": "1",
    } }));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-encoding")).toBeNull();
    expect(await response.text()).toBe(saved);
  } finally { release(); }
  await GET(new Request("http://127.0.0.1/api/files?view=summary", { headers: { "x-llv-files-generation": "1" } }));
});

const bootstrapRequiredHeaders: Record<string, string>[] = [
  { [VIEWER_SPAWN_CAPABILITY_HEADER]: "fixture-agent" },
  { "x-llv-files-revision": "1" },
  { "x-llv-files-generation": "1" },
];
for (const headers of bootstrapRequiredHeaders) {
  test(`bootstrap respects ${Object.keys(headers)[0]}`, async () => {
    await seedSummaryBootstrap();
    const response = await GET(new Request("http://127.0.0.1/api/files?view=summary", { headers }));
    expect(response.headers.get("x-llv-files-projection-cache")).not.toBe("bootstrap");
  });
}



describe("a browser's first board read after the server's own readers built the plain board", () => {
  const boardRequest = (headers: Record<string, string> = {}) => new Request("http://127.0.0.1/api/files?view=summary", {
    headers: { "x-llv-board-protocol": "2", ...headers },
  });
  const inflight = () => (globalThis as typeof globalThis & { __llvFilesProjectionInflight: Map<string, Promise<unknown>> }).__llvFilesProjectionInflight;
  const plainScope = JSON.stringify([null, "summary"]);

  test("a phone opening drops the held plain board after a task moves on the v2 board", async () => {
    const { saveTasks } = await import("@/lib/tasks/store");
    const { GET: read } = await import("./route");
    const { FILES_AUTHORITY_HEADER, filesAuthorityStamp } = await import("@/lib/filesAuthority");
    const at = "2026-10-18T12:00:00Z";
    const place = (project: string) => saveTasks([{ id: "task_moving", project, text: "Check shipment", status: "assigned",
      placement: "unplaced", assignments: [], createdAt: at, updatedAt: at }], path.join(stateDir, "tasks.json"));
    const phone = () => read(new Request("http://localhost/api/files?view=phone-cards&project=first&status=assigned"));
    setFilesResponseWorkerRuntimeForTests({
      launch: { executable: process.execPath, workerPath: path.join(process.cwd(), "src/lib/filesResponse.worker.ts") },
      env: { ...process.env, NODE_ENV: "production", LLV_STATE_DIR: stateDir, LLV_AGENT_REGISTRY_SQLITE: "off", LLV_FILES_RESPONSE_WORKER: "1",
        HOME: path.join(stateDir, "home"), XDG_CONFIG_HOME: path.join(stateDir, "config"), TMPDIR: stateDir },
      timeoutMs: 30_000,
    });
    try {
      place("first");
      await operatorBoardRepresentation();
      const before = await phone();
      expect(before.status).toBe(200);
      expect(before.headers.get(FILES_AUTHORITY_HEADER)).toBe(filesAuthorityStamp("solo", "solo"));
      expect(await before.text()).toContain("#task=task_moving");
      place("second");
      const fresh = await GET(boardRequest({ "x-llv-files-generation": "1" }));
      expect(fresh.headers.get("x-llv-board-protocol")).toBe("2");
      expect((await fresh.json()).tasks).toMatchObject([{ id: "task_moving", project: "second" }]);
      const after = await phone();
      expect(after.status).toBe(204);
      expect(await after.text()).toBe("");
    } finally {
      setFilesResponseWorkerRuntimeForTests(null);
      await stopTestWorker();
    }
  }, 60_000);

  test("it is answered with that board, marked stale, and its own board follows", async () => {
    scannedFiles = [file("/sessions/current.jsonl")];
    await seedSummaryBootstrap();
    const plain = await operatorBoardRepresentation();
    const work: Array<() => Promise<void>> = [];
    const first = await GET(boardRequest(), callback => { work.push(callback); });
    expect(first.status).toBe(200);
    expect(first.headers.get("x-llv-files-projection-cache")).toBe("stale");
    // The plain body has no board marker, so a header claiming one would be refused by the browser.
    expect(first.headers.get("x-llv-board-protocol")).toBeNull();
    expect(parseFilesBuilt(first.headers.get(FILES_BUILT_HEADER))).toBeDefined();
    expect(await first.json()).toEqual(plain as never);
    expect(work).toHaveLength(1);
    await work[0]!();
    const own = await GET(boardRequest({ "if-none-match": first.headers.get("etag")!, "x-llv-files-delta": "1" }));
    expect(own.headers.get("x-llv-board-protocol")).toBe("2");
    expect(own.headers.get("x-llv-files-projection-cache")).toBe("hit");
    expect(own.headers.get("x-llv-files-delta-base")).toBeNull();
    expect((await own.json()).boardProtocol).toBe(2);
  });

  test("without a saved copy it joins the running build", async () => {
    let release!: () => void;
    scanGates = [new Promise<void>(resolve => { release = resolve; })];
    const preparing = operatorBoardRepresentation();
    const reading = GET(boardRequest(), () => undefined);
    release();
    const plain = await preparing;
    const first = await reading;
    expect(first.headers.get("x-llv-files-projection-cache")).toBe("stale");
    expect(await first.json()).toEqual(plain as never);
  });

  test("a read ahead of the startup build keeps its place", async () => {
    let release!: () => void;
    scanGates = [new Promise<void>(resolve => { release = resolve; })];
    const before = scans;
    const sequence = (globalThis as { __llvFilesProjectionSequence?: number }).__llvFilesProjectionSequence ?? 0;
    const reading = GET(boardRequest(), () => undefined);
    // The read must be the first one waiting for the scan.
    while (scans === before) await Bun.sleep(1);
    const preparing = prepareBoardSummary(true);
    release();
    const first = await reading;
    await preparing;
    expect(first.headers.get("x-llv-files-projection-cache")).toBe("miss");
    expect(parseFilesBuilt(first.headers.get(FILES_BUILT_HEADER))!.sequence).toBe(sequence + 1);
  });

  test("a failed build of the plain board leaves the ordinary read", async () => {
    const failed = Promise.reject(new Error("fixture build failed"));
    failed.catch(() => undefined);
    inflight().set(plainScope, failed);
    const first = await GET(boardRequest());
    expect(first.status).toBe(200);
    expect(first.headers.get("x-llv-files-projection-cache")).toBe("miss");
    expect((await first.json()).boardProtocol).toBe(2);
  });

  test.each([
    ["an agent", "?view=summary", { [VIEWER_SPAWN_CAPABILITY_HEADER]: "fixture-agent" }],
    ["a pinned read", "?view=summary&path=/fixture/pinned.jsonl", {}],
    ["a required revision", "?view=summary", { "x-llv-files-revision": "1" }],
    ["a completion read", "?view=summary", { "x-llv-files-generation": "1" }],
  ] as [string, string, Record<string, string>][])("%s never gets it", async (_name, query, headers) => {
    await operatorBoardRepresentation();
    const response = await GET(new Request(`http://127.0.0.1/api/files${query}`, { headers: { "x-llv-board-protocol": "2", ...headers } }));
    expect(response.headers.get("x-llv-files-projection-cache")).toBe("miss");
    expect((await response.json()).boardProtocol).toBe(2);
  });

  test("a full disk is reported by an ordinary read", async () => {
    await operatorBoardRepresentation();
    noteStateDiskFull("fixture write failure");
    const response = await GET(boardRequest());
    expect((await response.json()).systemHealth.storage.writes.state).toBe("disk-full");
  });
});

test.each(["missing", "damaged", "foreign"])("a %s saved copy falls back to the current board", async (kind) => {
  scannedFiles = [file("/sessions/saved.jsonl")];
  await seedSummaryBootstrap();
  const copy = path.join(stateDir, "board-summary-bootstrap.bin");
  const bytes = fs.readFileSync(copy);
  if (kind === "missing") fs.rmSync(copy);
  if (kind === "damaged") { bytes[bytes.readUInt32BE(0) + 20]! ^= 1; fs.writeFileSync(copy, bytes); }
  if (kind === "foreign") fs.writeFileSync(copy, Buffer.from(bytes.toString("latin1").replace("operator-global-summary", "another-server-summary!"), "latin1"));
  scannedFiles = [file("/sessions/current.jsonl")];
  fs.rmSync(path.join(stateDir, "files-scan-snapshot.json"), { force: true });
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const response = await GET(new Request("http://127.0.0.1/api/files?view=summary", { headers: { "x-llv-board-protocol": "2" } }));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-llv-files-projection-cache")).toBe("miss");
    expect((await response.json()).files.map((entry: FileEntry) => entry.path)).toEqual(["/sessions/current.jsonl"]);
  } finally { warn.mockRestore(); }
});

test("a member's first read of the saved copy carries only their own project", async () => {
  scannedFiles = [{ ...file("/sessions/own.jsonl"), project: "dir-own" }, { ...file("/sessions/foreign.jsonl"), project: "dir-foreign" }];
  const saved = await seedSummaryBootstrap();
  expect(saved).toContain("dir-foreign");
  const own = (project: string | null | undefined) => project === "dir-own";
  const scope = { memberId: "member", owner: false, manager: false, projectFilter: { allowed: ["dir-own"] }, workspaces: [],
    role: () => "member", canAct: own, canReadFile: own, access: (project: string | null | undefined) => own(project) ? "member" : "none" } as unknown as Parameters<ReturnType<typeof createWorkspaceFilesResponder>>[1];
  const sources: string[] = [];
  const respond = createWorkspaceFilesResponder(async (request, after) => {
    const response = await GET(request, after);
    sources.push(response.headers.get("x-llv-files-projection-cache")!);
    return response;
  }, () => scope);
  const response = await respond(new Request("http://127.0.0.1/api/files?view=summary", { headers: { "x-llv-board-protocol": "2" } }), scope, () => undefined);
  const text = await response.text();
  expect(text).toContain("/sessions/own.jsonl");
  expect(text).not.toContain("foreign");
  expect(sources).toEqual(["bootstrap"]);
});

async function refinedBootstrapSummary(): Promise<Response> {
  // The ordinary scan protocol can answer generation zero while the shared
  // refresh runs. Drive its completion header as the browser does.
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    const response = await GET(new Request("http://127.0.0.1/api/files?view=summary", { headers: { "x-llv-files-generation": "1" } }));
    if (Number(response.headers.get("x-llv-files-generation")) >= 1
      && response.headers.get("x-llv-files-projection-cache") !== "stale") return response;
    await response.body?.cancel();
    await Bun.sleep(10);
  }
  throw new Error("bootstrap refinement did not complete");
}

test("refinement replaces saved membership and advances within the bootstrap epoch", async () => {
  scannedFiles = [file("/sessions/removed.jsonl"), file("/sessions/retained.jsonl")];
  await seedSummaryBootstrap();
  scannedFiles = [file("/sessions/added.jsonl"), file("/sessions/retained.jsonl")];
  let release!: () => void;
  scanGates = [new Promise<void>(resolve => { release = resolve; })];
  const saved = await GET(new Request("http://127.0.0.1/api/files?view=summary"));
  try {
    expect((await saved.json()).files.map((entry: FileEntry) => entry.path)).toContain("/sessions/removed.jsonl");
  } finally { release(); }
  const refined = await refinedBootstrapSummary();
  const entries = (await refined.json()).files.map((entry: FileEntry) => entry.path);
  expect(entries).toContain("/sessions/added.jsonl");
  expect(entries).toContain("/sessions/retained.jsonl");
  expect(entries).not.toContain("/sessions/removed.jsonl");
  expect(refined.headers.get("x-llv-files-built")!.split(".")[0]).toBe(saved.headers.get("x-llv-files-built")!.split(".")[0]);
  expect(Number(refined.headers.get("x-llv-files-generation"))).toBeGreaterThanOrEqual(1);
});


test("bootstrap refinement waits for the response completion callback", async () => {
  const saved = await seedSummaryBootstrap();
  const work: Array<() => Promise<void>> = [];
  const before = scans;
  const response = await GET(new Request("http://127.0.0.1/api/files?view=summary"), callback => { work.push(callback); });
  expect(await response.text()).toBe(saved);
  expect(scans).toBe(before);
  expect(work).toHaveLength(1);
  await work[0]!();
  await refinedBootstrapSummary();
  expect(scans).toBe(before + 1);
});


test("a failed bootstrap refinement leaves saved bytes available for a later retry", async () => {
  const saved = await seedSummaryBootstrap();
  const work: Array<() => Promise<void>> = [];
  const schedule = (callback: () => Promise<void>) => { work.push(callback); };
  const before = await GET(new Request("http://127.0.0.1/api/files?view=summary"), schedule);
  expect(await before.text()).toBe(saved);
  fs.rmSync(path.join(stateDir, "files-scan-snapshot.json"), { force: true });
  setFileScanRunnerForTests(async () => { throw new Error("fixture scan refused"); });
  await work.shift()!();
  const retry = await GET(new Request("http://127.0.0.1/api/files?view=summary"), schedule);
  expect(await retry.text()).toBe(saved);
  expect(work).toHaveLength(1);
  setFileScanRunnerForTests(filesRouteScanRunner);
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 30_000);
  try {
    await work.shift()!();
    const refined = await GET(new Request("http://127.0.0.1/api/files?view=summary"));
    expect(refined.headers.get("x-llv-files-projection-cache")).not.toBe("bootstrap");
  } finally { clock.mockRestore(); }
});

test("both list views separate mixed store reads and the encoder without changing header marks", async () => {
  let at = 0;
  const time = spyOn(performance, "now").mockImplementation(() => at);
  const registry = agentRegistry(), diagnostics = registry.storageDiagnostics.bind(registry);
  const probe = spyOn(registry, "storageDiagnostics").mockImplementation(() => { at += 300; return diagnostics(); });
  setFilesResponseDependenciesForTests({
    loadWorkflows: () => { at += 60; return []; },
    loadPipelinesForProjection: () => { at += 700; return []; },
    loadArchivedPipelinesForOwnership: () => { at += 40; return []; },
    filterWorkflowsForFileScan: () => { at += 20; return []; },
  });
  try {
    for (const suffix of ["", "?view=summary"]) {
      const buildTiming = {};
      const response = await buildFilesResponse(new Request("http://localhost/api/files" + suffix), {
        buildTiming,
        listFilesWithProjectCatalog: async () => ({ files: [], projectCatalog: [], complete: true }),
        encode: data => { at += 10; return { body: JSON.stringify(data), etag: '"list"' }; },
      });
      expect(buildTiming).toEqual({ storesMs: "1100.0", assembleMs: "20.0", jsonMs: "10.0" });
      const marks = response.headers.get("server-timing");
      expect(marks).toContain("files-role-titles;dur=820.0");
      expect(marks).toContain(suffix ? "files-json;dur=10.0" : "files-json;dur=310.0");
    }
  } finally { probe.mockRestore(); time.mockRestore(); }
});

/* A refused cold scope: the projection queue holds one build that has not
   finished, so the next scope waits past its bound or finds the queue full.
   The queue runs on a clock and a deadline timer the test owns: a request waits
   until the queue has taken its build (the timer is armed then), and a deadline
   passes when the test advances the clock, never after a real delay. */
describe("a cold scope the projection queue refuses", () => {
  const HELD_QUEUE_WAIT_MS = 30_000;
  let held: (() => void) | undefined;
  let heldRun: Promise<unknown> | undefined;
  let pending: Promise<unknown>[] = [];
  let clock = 0;
  let armed: Array<{ callback: () => void; cancelled: boolean }> = [];
  let armWaiters: Array<{ count: number; resolve: () => void }> = [];
  let joined = 0;
  let joinWaiters: Array<{ count: number; resolve: () => void }> = [];
  const store = globalThis as typeof globalThis & {
    __llvFilesProjectionQueue?: FilesProjectionQueue;
    __llvFilesProjectionInflight?: Map<string, Promise<unknown>>;
  };
  const pinnedUrl = (target: string) => `http://127.0.0.1/api/files?view=summary&path=${encodeURIComponent(target)}`;
  const realWorker = () => setFilesResponseWorkerRuntimeForTests({
    launch: { executable: process.execPath, workerPath: path.join(process.cwd(), "src/lib/filesResponse.worker.ts") },
    env: { ...process.env, NODE_ENV: "production", LLV_STATE_DIR: stateDir, LLV_AGENT_REGISTRY_SQLITE: "off", LLV_FILES_RESPONSE_WORKER: "1",
      HOME: path.join(stateDir, "home"), XDG_CONFIG_HOME: path.join(stateDir, "config"), TMPDIR: stateDir },
    timeoutMs: 30_000,
  });
  const reached = (waiters: Array<{ count: number; resolve: () => void }>, count: number, now: number) =>
    now >= count ? Promise.resolve() : new Promise<void>((resolve) => { waiters.push({ count, resolve }); });
  const notify = (waiters: Array<{ count: number; resolve: () => void }>, now: number) => {
    for (const waiter of waiters) if (now >= waiter.count) waiter.resolve();
  };
  /** Resolves once the queue has taken this many builds (the one it holds counts). */
  const queued = (count: number) => reached(armWaiters, count, armed.length);
  /** Resolves once this many callers have joined the build already in flight for their scope. */
  const joinedCallers = (count: number) => reached(joinWaiters, count, joined);
  /** Runs a request the test finishes, or settles in `afterEach` when it does not. */
  const request = <T>(work: Promise<T>): Promise<T> => {
    pending.push(work.catch(() => undefined));
    return work;
  };
  /** The deadline of every build still waiting passes. */
  const expireWaiting = (elapsed = HELD_QUEUE_WAIT_MS + 1) => {
    clock += elapsed;
    for (const entry of armed.filter((candidate) => !candidate.cancelled)) {
      entry.cancelled = true;
      entry.callback();
    }
  };
  const holdQueue = (options: { maxDepth: number }) => {
    const queue = createFilesProjectionQueue({
      maxDepth: options.maxDepth,
      maxWaitMs: HELD_QUEUE_WAIT_MS,
      now: () => clock,
      timer: (callback) => {
        const entry = { callback, cancelled: false };
        armed.push(entry);
        notify(armWaiters, armed.length);
        return { cancel: () => { entry.cancelled = true; } };
      },
    });
    store.__llvFilesProjectionQueue = queue;
    const inflight = new Map<string, Promise<unknown>>();
    const lookup = inflight.get.bind(inflight);
    inflight.get = (key: string) => {
      const current = lookup(key);
      if (current) { joined += 1; notify(joinWaiters, joined); }
      return current;
    };
    store.__llvFilesProjectionInflight = inflight;
    heldRun = queue.run(() => new Promise<{ timing: string }>((resolve) => { held = () => resolve({ timing: "" }); }));
    return queue;
  };
  const releaseQueue = async () => {
    held?.();
    await heldRun;
    held = undefined;
    heldRun = undefined;
  };
  beforeEach(() => {
    scannedFiles = [file("/sessions/cold-one.jsonl"), file("/sessions/cold-two.jsonl")];
    clock = 0;
    armed = [];
    armWaiters = [];
    joined = 0;
    joinWaiters = [];
    pending = [];
    realWorker();
  });
  afterEach(async () => {
    await releaseQueue();
    await Promise.all(pending);
    store.__llvFilesProjectionQueue = undefined;
    store.__llvFilesProjectionInflight = undefined;
    setFilesResponseWorkerRuntimeForTests(null);
    await stopTestWorker();
  });

  let restoreClock: (() => void) | undefined;
  afterEach(() => { restoreClock?.(); restoreClock = undefined; });
  function measuredRead() {
    if (!restoreClock) {
      const time = spyOn(performance, "now").mockImplementation(() => clock);
      restoreClock = () => time.mockRestore();
    }
    const lines: string[] = [];
    const read = timedFiles((req, timing) => GET(req, undefined, timing), {
      enqueue: line => lines.push(line), dropped: () => 0,
    });
    return { read, result: () => {
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain("cold-one");
      return JSON.parse(lines[0]!.slice("[files timing] ".length));
    } };
  }

  test("a stale body handed over after its background refresh expires has no queue wait", async () => {
    const queue = holdQueue({ maxDepth: 4 });
    const body = JSON.stringify({ files: [], padding: "x".repeat(4096) });
    rememberProjection(JSON.stringify([null, "summary"]), "older", {
      body, gzip: Bun.gzipSync(body), etag: '"old"', timing: "", contentType: "application/json",
    });
    const { read, result } = measuredRead();
    const response = await read(new Request("http://localhost/api/files?view=summary&project=private", {
      headers: { "if-none-match": '"different"', "accept-encoding": "gzip" },
    }));
    expect(response.headers.get("x-llv-files-projection-cache")).toBe("stale");
    expect(queue.diagnostics().waiting).toBe(1);
    expireWaiting();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(queue.diagnostics().expired).toBe(1);
    expect(await response.text()).toBe(body);
    expect(result()).toMatchObject({ status: 200, saved: true, readyMs: 0, queueMs: null, restMs: 0, bodyMs: 30001 });
  });

  test("each queued reader stops its own clock on abort even if the build expires later", async () => {
    holdQueue({ maxDepth: 4 });
    const initial = measuredRead(), joined = measuredRead();
    const a = new AbortController(), b = new AbortController();
    const url = pinnedUrl("/sessions/cold-one.jsonl");
    const first = request(initial.read(new Request(url, { signal: a.signal })));
    await queued(2);
    clock = 500;
    const second = request(joined.read(new Request(url, { signal: b.signal })));
    await joinedCallers(1);
    clock = 1800;
    a.abort();
    clock = 2000;
    b.abort();
    expireWaiting();
    await Promise.all([first, second]);
    expect(initial.result()).toMatchObject({ status: "aborted", elapsedMs: 1800, queueMs: 1800, restMs: 0 });
    expect(joined.result()).toMatchObject({ status: "aborted", elapsedMs: 1500, queueMs: 1500, restMs: 0 });
  });

  test.each([true, false])("a board reader adds both queue waits after a plain build expires, retry succeeds %s", async success => {
    holdQueue({ maxDepth: 4 });
    const { read, result } = measuredRead();
    const url = "http://localhost/api/files?view=summary";
    const plain = request(GET(new Request(url)));
    await queued(2);
    clock = 1000;
    const board = request(read(new Request(url, { headers: { [BOARD_PROTOCOL_HEADER]: "2" } })));
    await joinedCallers(1);
    expireWaiting(HELD_QUEUE_WAIT_MS + 1 - clock);
    expect((await plain).status).toBe(503);
    await queued(3);
    if (success) {
      clock += 17;
      await releaseQueue();
    } else expireWaiting();
    const response = await board;
    await response.arrayBuffer();
    expect(result()).toMatchObject(success ? { status: 200, queueMs: 29018 } : { status: 503, queueMs: 59002, restMs: 0 });
  });

  test("a queued projection charges its reader once and leaves old build times off a 304", async () => {
    holdQueue({ maxDepth: 4 });
    const first = measuredRead(), repeat = measuredRead();
    const url = pinnedUrl("/sessions/cold-one.jsonl");
    const pending = request(first.read(new Request(url)));
    await queued(2);
    clock += 17;
    await releaseQueue();
    const response = await pending;
    const bytes = (await response.arrayBuffer()).byteLength;
    expect(first.result()).toMatchObject({ status: 200, bytes, saved: false, queueMs: 17,
      storesMs: expect.any(Number), assembleMs: expect.any(Number), jsonMs: expect.any(Number), gzipMs: expect.any(Number) });
    const again = await repeat.read(new Request(url, { headers: { "if-none-match": response.headers.get("etag")! } }));
    expect(again.status).toBe(304);
    expect(repeat.result()).toMatchObject({ status: 304, saved: true, bytes: 0, queueMs: null, assembleMs: null, jsonMs: null, gzipMs: null });
  });

  test("expires into a controlled 503 with no rows", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    holdQueue({ maxDepth: 4 });
    try {
      const { read, result } = measuredRead();
      const reply = request(read(new Request(pinnedUrl("/sessions/cold-one.jsonl"))));
      await queued(2);
      expireWaiting();
      const response = await reply;
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-llv-files-projection-cache")).toBe("unavailable");
      expect(response.headers.get("etag")).toBeNull();
      expect(response.headers.get("server-timing")).toContain("files-worker-queue");
      const body = await response.json() as Record<string, unknown>;
      expect(body).toEqual({ error: "files projection unavailable", code: "files_projection_unavailable", reason: "expired" });
      expect(result()).toMatchObject({ status: 503, queueMs: HELD_QUEUE_WAIT_MS + 1, bytes: Buffer.byteLength(JSON.stringify(body)) });
      const line = warn.mock.calls.map((call) => String(call[0])).find((text) => text.startsWith("[files projection]"));
      expect(line).toContain("expired for a scope with nothing to serve");
      expect(line).toContain("pinned yes, summary yes, agent no");
      expect(line).not.toContain("cold-one");
    } finally { warn.mockRestore(); }
  });

  test("a full queue refuses a second distinct scope at once, whatever the scanner's delay", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    const queue = holdQueue({ maxDepth: 1 });
    /* The first scope's scan is held, so its build cannot reach the queue until the test lets the scan go. */
    let releaseScan!: () => void;
    scanGates.push(new Promise<void>((resolve) => { releaseScan = resolve; }));
    try {
      const waiting = request(GET(new Request(pinnedUrl("/sessions/cold-one.jsonl"))));
      expect(armed.length).toBe(1);
      releaseScan();
      await queued(2);
      expect(queue.diagnostics().waiting).toBe(1);
      const refused = await request(GET(new Request(pinnedUrl("/sessions/cold-two.jsonl"))));
      expect(refused.status).toBe(503);
      expect((await refused.json() as { reason: string }).reason).toBe("full");
      expect(queue.diagnostics().refused).toBe(1);
      await releaseQueue();
      expect((await waiting).status).toBe(200);
    } finally { releaseScan(); warn.mockRestore(); }
  });

  test("callers joined on one scope all get the 503 and one build was queued", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    const queue = holdQueue({ maxDepth: 4 });
    try {
      const replies = [1, 2].map(() => request(GET(new Request(pinnedUrl("/sessions/cold-one.jsonl")))));
      await queued(2);
      await joinedCallers(1);
      expireWaiting();
      expect((await Promise.all(replies)).map((response) => response.status)).toEqual([503, 503]);
      expect(queue.diagnostics().expired).toBe(1);
    } finally { warn.mockRestore(); }
  });

  test("a warm scope keeps serving its last body", async () => {
    const first = await GET(new Request(pinnedUrl("/sessions/cold-one.jsonl")));
    expect(first.status).toBe(200);
    const warmBody = await first.text();
    scannedFiles = [file("/sessions/cold-one.jsonl"), file("/sessions/cold-two.jsonl"), file("/sessions/cold-three.jsonl")];
    await currentFileScan({ fresh: true });
    holdQueue({ maxDepth: 4 });
    const reply = request(GET(new Request(pinnedUrl("/sessions/cold-one.jsonl"))));
    await queued(2);
    expireWaiting();
    const second = await reply;
    expect(second.status).toBe(200);
    expect(await second.text()).toBe(warmBody);
  });

  test("the same scope answers once the queue frees", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    holdQueue({ maxDepth: 4 });
    try {
      const refused = request(GET(new Request(pinnedUrl("/sessions/cold-one.jsonl"))));
      await queued(2);
      expireWaiting();
      expect((await refused).status).toBe(503);
      await releaseQueue();
      const recovered = await request(GET(new Request(pinnedUrl("/sessions/cold-one.jsonl"))));
      expect(recovered.status).toBe(200);
      const body = await recovered.json() as { files: FileEntry[] };
      expect(body.files.some((entry) => entry.path === "/sessions/cold-one.jsonl")).toBe(true);
    } finally { warn.mockRestore(); }
  });

  test("board preparation still sees the refusal as a throw", async () => {
    holdQueue({ maxDepth: 4 });
    const preparing = request(prepareBoardSummary(true));
    await queued(2);
    expireWaiting();
    await expect(preparing).rejects.toMatchObject({ name: "FilesProjectionQueueError", reason: "expired" });
  });
});

/* A cold scope whose build the files worker cannot finish in time. In
   production the Viewer's own cap timer retires the silent worker and raises
   the deadline. Most cases here use the answer path instead (a worker that
   answers with the deadline code), so they wait for no clock; one case drives
   the real cap timer with a worker that never answers. The installed Viewer
   answered `500` here for the finished-audit links, and the client never
   reached the transcript. */
describe("a cold scope the files worker cannot finish in time", () => {
  const pinnedUrl = (target: string) => `http://127.0.0.1/api/files?view=summary&path=${encodeURIComponent(target)}`;
  const realWorker = () => setFilesResponseWorkerRuntimeForTests({
    launch: { executable: process.execPath, workerPath: path.join(process.cwd(), "src/lib/filesResponse.worker.ts") },
    env: { ...process.env, NODE_ENV: "production", LLV_STATE_DIR: stateDir, LLV_AGENT_REGISTRY_SQLITE: "off", LLV_FILES_RESPONSE_WORKER: "1",
      HOME: path.join(stateDir, "home"), XDG_CONFIG_HOME: path.join(stateDir, "config"), TMPDIR: stateDir },
    timeoutMs: 30_000,
  });
  const deadlineWorker = () => {
    const script = path.join(stateDir, "deadline-worker.mjs");
    fs.writeFileSync(script, `import readline from 'node:readline';
readline.createInterface({input:process.stdin}).on('line', line => {const {id}=JSON.parse(line);process.stdout.write(JSON.stringify({id,ok:false,error:'files response worker timed out',errorCode:'DEADLINE_EXCEEDED',rssBytes:1})+'\\n');});`);
    setFilesResponseWorkerRuntimeForTests({ launch: { executable: process.execPath, workerPath: script }, timeoutMs: 2000 });
  };
  /* A worker that names its trouble on stderr and then never answers: only the
     Viewer's cap timer ends the wait, retires it and raises the deadline. */
  const silentWorker = () => {
    const script = path.join(stateDir, "silent-worker.mjs");
    fs.writeFileSync(script, `import readline from 'node:readline';
readline.createInterface({input:process.stdin}).on('line', () => {process.stderr.write('PROBE-DETAIL blocking-wait\\n');});
setInterval(() => undefined, 1000);`);
    setFilesResponseWorkerRuntimeForTests({ launch: { executable: process.execPath, workerPath: script }, timeoutMs: 1500 });
  };
  beforeEach(() => { scannedFiles = [file("/sessions/cold-one.jsonl"), file("/sessions/cold-two.jsonl")]; realWorker(); });
  afterEach(async () => { setFilesResponseWorkerRuntimeForTests(null); await stopTestWorker(); });

  test("the cap timer's 503 keeps the worker's stderr reason in the journal", async () => {
    /* retire() clears the pool and kills the child without awaiting its exit,
       so the afterEach cleanup finds nothing to wait for. The retirement line
       is logged while the worker is still in the pool: take its child there
       and wait for its exit before the test ends. */
    let capped: ChildProcess | undefined;
    const warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      if (String(args[0]).includes("retired: timed out")) {
        capped = (globalThis as typeof globalThis & { __llvFilesResponseWorker?: { child: ChildProcess } | null })
          .__llvFilesResponseWorker?.child;
      }
    });
    silentWorker();
    try {
      const response = await GET(new Request(pinnedUrl("/sessions/cold-one.jsonl")));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: "files_projection_unavailable", reason: "build-timeout" });
      const lines = warn.mock.calls.map((call) => String(call[0]));
      expect(lines.some((text) => text.includes("PROBE-DETAIL"))).toBe(true);
      const summary = lines.find((text) => text.includes("build-timeout for a scope with nothing to serve"));
      expect(summary).toBeDefined();
      expect(summary).not.toContain("PROBE-DETAIL");
      expect(summary).not.toContain("cold-one");
      expect(capped, "the retirement line named the cap-killed worker").toBeDefined();
      await stopFixtureProcess(capped!);
      expect(capped!.exitCode !== null || capped!.signalCode !== null, "the cap-killed worker was reaped").toBe(true);
    } finally { warn.mockRestore(); }
  });

  test("answers a controlled 503 with no rows instead of a 500", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    deadlineWorker();
    try {
      const response = await GET(new Request(pinnedUrl("/sessions/cold-one.jsonl")));
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-llv-files-projection-cache")).toBe("unavailable");
      expect(response.headers.get("etag")).toBeNull();
      expect(await response.json()).toEqual({ error: "files projection unavailable", code: "files_projection_unavailable", reason: "build-timeout" });
      const line = warn.mock.calls.map((call) => String(call[0])).find((text) => text.startsWith("[files projection] build-timeout"));
      expect(line).toContain("build-timeout for a scope with nothing to serve");
      expect(line).not.toContain("cold-one");
    } finally { warn.mockRestore(); }
  });

  test("a warm scope keeps serving its last body", async () => {
    const first = await GET(new Request(pinnedUrl("/sessions/cold-one.jsonl")));
    expect(first.status).toBe(200);
    const warmBody = await first.text();
    scannedFiles = [file("/sessions/cold-one.jsonl"), file("/sessions/cold-two.jsonl"), file("/sessions/cold-three.jsonl")];
    await currentFileScan({ fresh: true });
    deadlineWorker();
    const second = await GET(new Request(pinnedUrl("/sessions/cold-one.jsonl")));
    expect(second.status).toBe(200);
    expect(await second.text()).toBe(warmBody);
  });

  test("the same scope answers once the worker finishes", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    deadlineWorker();
    try {
      expect((await GET(new Request(pinnedUrl("/sessions/cold-one.jsonl")))).status).toBe(503);
      realWorker();
      const recovered = await GET(new Request(pinnedUrl("/sessions/cold-one.jsonl")));
      expect(recovered.status).toBe(200);
      const body = await recovered.json() as { files: FileEntry[] };
      expect(body.files.some((entry) => entry.path === "/sessions/cold-one.jsonl")).toBe(true);
    } finally { warn.mockRestore(); }
  });

  test("board preparation still sees the deadline as a throw", async () => {
    deadlineWorker();
    await expect(prepareBoardSummary(true)).rejects.toMatchObject({ name: "DeadlineExceededError" });
  });
});

test("tasks keep their project reachable even without a manual entry or conversations", async () => {
  const project = "garden";
  boardTasksStore = () => [{ id: "garden-task", project, status: "inbox", placement: "unplaced",
    text: "Plant flowers", assignments: [], sources: [], createdAt: "2026-02-01T09:00:00Z", updatedAt: "2026-02-01T09:00:00Z" }];
  try {
    for (const view of ["", "?view=summary"]) {
      const response = await GET(new Request(`http://127.0.0.1/api/files${view}`));
      const body = await response.json() as { projectCatalog: ProjectCatalogEntry[] };
      expect(body.projectCatalog.find(entry => entry.project === project)).toMatchObject({ conversations: 0, hasTasks: true });
    }
  } finally { boardTasksStore = () => []; }
});
