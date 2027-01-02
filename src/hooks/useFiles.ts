"use client";

import { OVERVIEW } from "@/lib/client/projectNameCache";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";

import { FLOWS_CHANGED_EVENT } from "@/components/flows/flowModel";
import { PIPELINES_CHANGED_EVENT, PIPELINES_PATCHED_EVENT } from "@/components/pipelines/pipelineEvents";
import { SESSION_TITLES_CHANGED_EVENT } from "@/components/session/sessionTitleApi";
import { TASKS_CHANGED_EVENT } from "@/components/tasks/taskApi";
import { canonicalClientProject } from "@/lib/projects/clientAliases";
import { ownerReadsWithheld, readTeamAuthority, refreshTeamView, sameReader, subscribeTeamAuthority, useOwnerReadsWithheld } from "@/components/team/teamClient";
import { readConfirmedWorkspaces, readWorkspacesAsked, refreshWorkspaces, subscribeConfirmedWorkspaces, workspacesOvertaken } from "@/components/team/workspacesClient";
import { noteServedReader } from "@/lib/client/readerEvidence";
import { FILES_BUILT_HEADER, filesBuiltBefore, filesBuiltSuperseded, parseFilesBuilt, type FilesBuilt } from "@/lib/filesBuilt";
import { applyBoardDelta, BOARD_PROTOCOL_HEADER, BOARD_SCOPE_HEADER, type BoardDelta } from "@/lib/boardDelta";
import { applyFilesDelta, FILES_DELTA_ACCEPT_HEADER, FILES_DELTA_BASE_HEADER, type FilesDelta } from "@/lib/filesDelta";
import { WORKSPACE_ERROR_HEADER } from "@/lib/team/contract";
import { FILES_AUTHORITY_HEADER, filesAuthorityStamp, SOLO_AUTHORITY, workspacesAuthority } from "@/lib/filesAuthority";
import { documentHidden, hiddenTrafficSuspended } from "@/lib/client/hiddenTraffic";
import { createRuntimeFilesStatusProjection } from "@/lib/client/runtimeFilesStatus";
import { FILES_CHANGED_EVENT, requestFilesRefresh } from "@/lib/filesEvents";
import { CREATION_RECEIPT_LIMIT, usableSnapshot, usableCreationLocators, FILES_SNAPSHOT_MAX_BYTES, FILES_SNAPSHOT_VERSION, indexedDbFilesSnapshotStore, type CreationLocator, type CreationLocators, type FilesSnapshotStore } from "@/lib/client/filesSnapshotStore";
import type { PipelineCreationReceipt } from "@/lib/pipelines/creationQueue";
import type { Flow } from "@/lib/flows/types";
import { EMPTY_FILES_WORK_LINKS, type FilesWorkLinks, type ResolvedWorkLinks } from "@/lib/forge/workLinks";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";
import type { PrototypeReviewNotice } from "@/lib/prototypeReview/types";
import type { SecretRequestNotice } from "@/lib/secretRequests/view";
import type { StateWriteHealth } from "@/lib/state/diskFull";
import type { BoardWindow, FileEntry, FilesResponse, ProjectCatalogEntry } from "@/lib/types";
import type { Workflow } from "@/lib/workflows/types";

import { boundedRead, TASK_READ_TIMEOUT_MS } from "./boundedRead";
import { createBoundedPublisher, type BoundedPublisher } from "./boundedTransition";
import { getRuntimeBus, isRuntimeUiEnabled, type RuntimeFrame } from "./runtimeBus";

/** The universal fallback cadence — also the only source for legacy sessions. */
const POLL_MS = 10_000;
// A member's session stream excludes installation-wide files.revision events.
// A conditional answer schedules the refresh that the next poll observes.
const MEMBER_POLL_MS = 1_000;
function memberBoard() {
  const { view, signInRequired } = readTeamAuthority();
  return !signInRequired && view?.mode === "team" && view.me?.role === "member";
}
/** How many full task records, and separately lanes, an opened card keeps. */
export const HYDRATED_LIMIT = 32;

export type CreationCard = { id: string; receipt?: PipelineCreationReceipt;
  status: "accepted" | "lagging" | "refused" | "unavailable" | "restoring" | "revoked" | "linkPending";
  recoveryUnavailable?: boolean; link?: CreationLocator["link"] };
type CreationAuthority = { owner: string; signature: string };
export const CREATION_REQUEST_TIMEOUT_MS = 30_000;
export type CreationReservation = { signal: AbortSignal; current(): boolean; release(): void; accept(pipeline: Pipeline, queuedAt: string, link?: CreationLocator["link"]): Promise<boolean> };
const EMPTY_CREATIONS: readonly CreationCard[] = [];
const EMPTY_CREATION_IDS: readonly string[] = [];

/** Whether the server served this catalog under `authority`. An answer that
    names no scope, or another one, is never stored as this member's: the
    session cookie can move to another member while the tab still shows the
    previous one's views. */
const servedTo = (catalog: { served?: string }, authority: CreationAuthority | null): boolean =>
  Boolean(authority && catalog.served === filesAuthorityStamp(authority.owner, authority.signature));

/** Whether a catalog was served to another reader after the workspaces were
    asked for: they stand for nobody until they are asked again. */
function readerUnsettled(): boolean {
  const { view, signInRequired } = readTeamAuthority();
  const workspaces = readConfirmedWorkspaces();
  return Boolean(view && !signInRequired && workspaces && workspacesOvertaken(workspaces, readWorkspacesAsked()));
}

/** Who is reading, with everything they read, from one answer: the workspaces
    name both (`workspacesAuthority`). The team's answer only confirms them, and
    where it names another member the later of the two is right: later
    workspaces stand alone, and later team news leaves nobody confirmed. */
export function browserCreationAuthority(): CreationAuthority | null {
  const { view, signInRequired, asked } = readTeamAuthority();
  if (signInRequired || !view) return null;
  const workspaces = readConfirmedWorkspaces();
  const teamIsLater = asked > readWorkspacesAsked();
  if (view.mode === "solo" && (!workspaces || teamIsLater)) return { owner: SOLO_AUTHORITY, signature: SOLO_AUTHORITY };
  if (!workspaces || readerUnsettled()) return null;
  if (!teamIsLater) return workspacesAuthority(workspaces);
  return workspaces.mode === "team" && workspaces.reader?.id === view.me?.id ? workspacesAuthority(workspaces, view.me?.role) : null;
}
/** Debounce after a `files.revision` event before the pure GET fires. */
const FILES_DEBOUNCE_MS = 400;
const FILES_REVISION_RETRY_MS = 1_000;
const FILES_GENERATION_RETRY_MS = 25;
const FILES_GENERATION_RETRY_MAX_MS = 1_000;
/** Failed initial hydration: first retry, then doubling to the ceiling (#696). */
const FILES_HYDRATE_RETRY_MS = 1_000;
const FILES_HYDRATE_RETRY_MAX_MS = 30_000;
/* A hidden desktop tab keeps its feed for the chimes and the title count, at
   a slower cadence (#1994): revisions coalesce into one delta read at most
   this often, and the fallback poll runs at most this often. */
export const HIDDEN_REVISION_COALESCE_MS = 10_000;
export const HIDDEN_POLL_MS = 30_000;

export interface FilesData {
  files: FileEntry[];
  /** Membership added by the current deep-link request above the global cap. */
  pinOverlayPaths: string[];
  /** Successful request URL that produced `files`; used for scope-aware effects. */
  requestScope: string | null;
  projectCatalog: ProjectCatalogEntry[];
  projectAliases: Record<string, string>;
  projectDisplayNames: Record<string, string>;
  /** Server-durable crowned projects: pinned to the top of the rail. */
  crownedProjects: string[];
  /** Server-durable shelved projects (PUT /api/projects/settings `archived`). */
  archivedProjects: string[];
  projectCwds: Record<string, string>;
  flows: Flow[];
  pipelines: Pipeline[];
  workflows: Workflow[];
  tasks: BoardTask[];
  /** The orchestrators' own open questions, which no task carries
      (docs/design/operator-decision-forms.md §2.2). */
  seatDecisions?: PrototypeReviewNotice[];
  secretRequestNotices?: SecretRequestNotice[];
  /** Set when the server's pipelines store failed closed for this poll. */
  pipelinesError?: string;
  systemHealth: FilesResponse["systemHealth"];
  conversationAliases: Record<string, string>;
  /** `spawn:<launchId>` → canonical conversation id (issue #569). */
  launchRoutes: Record<string, string>;
  /** Resolved PR and issue links (#2059). */
  workLinks: FilesWorkLinks;
  /** The board summary's retention window and its per-project count of
      omitted older finished tasks (docs/design/board-cold-load-summary.md).
      Absent on a full catalog, which omits nothing. */
  boardWindow?: BoardWindow;
  loaded: boolean;
  /** The rows above were fetched for exactly `requestScope`. False while a
      newly requested scope — a deep-link pin — is still loading and the
      freshest certified representation of another scope stands in for it
      (#1432): the board keeps painting what it has instead of a placeholder,
      and only a certified payload may make scope-specific claims such as
      "the pinned transcript is not in the feed". */
  scopeCertified: boolean;
  accessDenied?: boolean;
  /** Consecutive `/api/files` failures since the last success (issue #696).
      Non-zero means everything above is unconfirmed: an empty catalog is a
      failed fetch, and the UI must say so instead of presenting the affirmative
      "nothing is running right now" / "No logs yet" idle copy. */
  catalogFailures: number;
  /** The rows above are the last answer an earlier document certified,
      restored from this browser's snapshot (#2071) and not yet confirmed by
      the network in this one. `loaded` stays false meanwhile, so everything
      that ACTS on data keeps waiting; only rendering reads `loaded || cached`. */
  cached?: boolean;
  /** These rows are the browser's saved board. A `304` confirms them and keeps
      this; an answer with a body replaces both (`src/lib/client/phoneOpen.ts`). */
  restored?: true;
  /** While `catalogFailures` is above zero: when the first failure of this
      streak happened, and when the last good answer landed (epoch ms, null
      if none in this document). They date the reconnecting state (#2071);
      both are absent while the catalog answers. */
  failingSince?: number;
  lastSuccessAt?: number | null;
  /** The scan generation the server built these rows from, as it said with
      them (#2072). Every paint records it; nothing older than what is on
      screen is painted, so a board that went back in time shows here. */
  builtGeneration?: number;
  /** The server serves the last completed scan because the newest one reached
      a memory or time limit. Absent once a scan completes. */
  scanWarning?: "memory-cap" | "time-cap";
}

function scanWarningOf(response: Response): FilesData["scanWarning"] {
  const value = response.headers.get("x-llv-files-warning");
  return value === "memory-cap" || value === "time-cap" ? value : undefined;
}

const HEALTHY_SYSTEM = {};
const EMPTY: FilesData = { files: [], pinOverlayPaths: [], requestScope: null, projectCatalog: [], projectAliases: {}, projectDisplayNames: {}, crownedProjects: [], archivedProjects: [], projectCwds: {}, flows: [], pipelines: [], workflows: [], tasks: [], systemHealth: HEALTHY_SYSTEM, conversationAliases: {}, launchRoutes: {}, workLinks: EMPTY_FILES_WORK_LINKS, loaded: false, scopeCertified: false, catalogFailures: 0 };

export function filesApiUrl(_project?: string | null, pinnedPath?: string | null): string {
  const params: string[] = ["view=summary"];
  /* A pending legacy `#f=` target: the scanner keeps this exact transcript in
     the capped feed so the deep link can resolve its conversation id even
     when the path is a demoted archived predecessor. */
  if (pinnedPath) params.push("path=" + encodeURIComponent(pinnedPath));
  return params.length ? "/api/files?" + params.join("&") : "/api/files";
}

type FilesFetcher = (input: string, init?: RequestInit) => Promise<Response>;
/** The server's own representation, exactly as certified by its ETag — what a
    delta applies to. Rows are shared with the published snapshot. */
type RawFilesResponse = Record<string, unknown>;
/** A full global response already contains the exact JSON needed by IndexedDB.
    Delta results have their own identity and must encode the reconstructed body. */
const fullCatalogText = new WeakMap<RawFilesResponse, string>();
function catalogText(raw: RawFilesResponse): string {
  return fullCatalogText.get(raw) ?? JSON.stringify(raw);
}
type Representation = {
  data: FilesData;
  etag?: string;
  raw?: RawFilesResponse;
  /** What the server built `data` from (#2072). A 304 re-dates it: the same
      body confirmed later is the same state as of later. */
  built?: FilesBuilt;
  /** The stamp of the authority the server last served or confirmed these
      bytes under (`filesAuthority.ts`). Only bytes stamped for the member this
      browser confirmed are kept for the next document. */
  served?: string;
  /** This scope's rows while `data` is older than the screen, kept for as
      long as neither side moves. */
  forward?: { base: FilesData; data: FilesData };
};
type CompletionRetry = {
  pinnedPath?: string | null;
  revision?: number;
  targetGeneration: number;
  logicalGeneration: number;
  attempt: number;
  /** `parked`: the tab is hidden. The retry keeps its target generation,
      pin and attempt, and is rescheduled when the tab is shown (#1994). */
  phase: "scheduled" | "queued" | "active" | "parked" | "canceled";
  timer?: ReturnType<typeof setTimeout>;
  controller?: AbortController;
};

/** How one record read ended. `"missing"`: the server answered that the id is
    no task this reader can be told about. `"withheld"`: it answered a task,
    in a project this reader's catalog does not show, so the record cannot be
    drawn here and the id is still a task. `"overtaken"`: the server answered
    a full record at another revision than the catalog row's, so the record
    and the catalog disagree only until the catalog moves; the reader keeps
    waiting for that row. `false`: the read failed or went unanswered, and
    says nothing either way. */
type RecordResult = boolean | "missing" | "withheld" | "overtaken";

export interface FilesClientCache {
  /** The server window minus older tasks carried locally after a direct read. */
  readBoardWindow(): BoardWindow | undefined;
  creationCards(): readonly CreationCard[];
  materializedCreationIds(): readonly string[];
  reserveCreation(): CreationReservation | null;
  restoreCreations(locators: CreationLocators): void;
  reconcileCreations(background?: boolean): Promise<void>;
  dismissCreation(id: string): Promise<void>;
  attachCreationLink(id: string): Promise<string | null>;
  refreshCreationAuthority(): void;
  read(): FilesData;
  /** Return only the representation previously certified for this request URL. */
  readScope(pinnedPath?: string | null): FilesData;
  revalidate(pinnedPath?: string | null, revision?: number, signal?: AbortSignal): Promise<FilesData>;
  /** Read machine write health without scanning or building a representation. */
  revalidateWriteHealth(signal?: AbortSignal): Promise<void>;
  subscribe(
    listener: (data: FilesData, priority?: "background" | "urgent") => void,
    pinnedPath?: string | null,
  ): () => void;
  /** Hear every publish of the newest state, in any scope, without keeping a
      scope subscribed. */
  watch(listener: () => void): () => void;
  /** One string for the older tasks the catalog left out (of `projects`, or
      of every project): it moves when one leaves, joins or changes, and stays
      through every other update. */
  omittedMarks(projects?: readonly string[]): string;
  /** Layer one pipeline record over the server snapshot without a refetch — an
      optimistic local mutation (`confirmed: false`, held until reverted or
      confirmed) or a PATCH/POST echo (`confirmed: true`, held only until a scan
      requested after the echo lands and becomes authoritative). */
  applyPipeline(pipeline: Pipeline, confirmed: boolean): void;
  /** Drop a local overlay (a failed optimistic mutation) — the server snapshot
      is authoritative again. */
  revertPipeline(id: string): void;
  /** Layer one task row over the server snapshot without a refetch (#1836).
      Confirmed (a server echo), it is held only until a scan requested after
      the apply carries the row, exactly as a confirmed pipeline echo is;
      unconfirmed (an optimistic local write), until it is confirmed or
      reverted. */
  applyTask(task: BoardTask, confirmed?: boolean): void;
  /** A write the server confirmed: bring an opened older task up to the row
      it answered. Only such a row needs it; the next scan carries the rest. */
  acceptTaskEcho(task: BoardTask): void;
  /** Drop a task overlay (a failed optimistic write). */
  revertTask(id: string): void;
  /** Read one task's full record (`/api/tasks?id=`) into the bounded hydrated
      map. The board summary row is shown as that record while both carry the
      same revision (docs/design/board-cold-load-summary.md, "Card open").
      Resolves "missing" for an absent task, "withheld" for a task this
      reader's catalog cannot place, "overtaken" for a record answered at
      another revision than the row's, and false for a failed read. */
  catalogEpoch(): number;
  readTaskRecord(id: string, retry?: boolean): Promise<RecordResult>;
  /** The same for one lane (`GET /api/pipelines/:id`), matched on `boardRevision`. */
  readPipelineRecord(id: string, retry?: boolean): Promise<boolean | "overtaken">;
  /** Layer a freshly admitted launch conversation (the client-built
      `spawn:<launchId>` card, issue #919) over the server snapshot without a
      refetch, so the board renders the live window the moment the spawn receipt
      arrives. The overlay yields row-for-row to the server once a scan carries
      the same path or the same conversation, and is retired entirely then — a
      stale or reconnecting feed can only delay the confirmation, never orphan
      the launch. */
  applySpawnedConversation(file: FileEntry): void;
  /** Paint an answer an earlier document certified (#2071): published as
      `cached` and remembered under its ETag, so the first request of this
      document is conditional. Ignored once anything has loaded. */
  hydrate(record: { etag: string; text: string }): boolean;
  /** The global scope's representation, when the network certified it in
      this document: what the snapshot store keeps, and only while `served`
      names the authority it is stored for. */
  certifiedGlobal(): { etag: string; raw: Record<string, unknown>; served?: string } | null;
  /** The tab hid: abort completion retries in flight and park every retry
      chain until {@link resumeCompletionRetries}. Idempotent. */
  pauseCompletionRetries(): void;
  /** The tab is visible again: reschedule every parked retry chain. */
  resumeCompletionRetries(): void;
  /** Cancel owned retries and detach subscribers. A disposed cache is inert. */
  dispose(): void;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/** `work`, or the abort of `signal` the moment it happens, whatever the
    transport does with the signal it was given. An answer that arrives after
    the abort goes to `late`, so nothing it holds stays open. */
function settledOrAborted<T>(work: Promise<T>, signal: AbortSignal, late?: (value: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let aborted = false;
    const abort = () => {
      aborted = true;
      reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    work.then((value) => {
      signal.removeEventListener("abort", abort);
      if (aborted) late?.(value);
      else resolve(value);
    }, (error) => {
      signal.removeEventListener("abort", abort);
      if (!aborted) reject(error);
    });
  });
}

/** A completion retry that reached the network while the tab was hidden. Not
    a server failure, so it never counts against the catalog. */
class ParkedRetry extends Error {
  override name = "AbortError";
}

function equalValue(left: unknown, right: unknown): boolean {
  // The board protocol preserves untouched subtrees. Even a one-row patch
  // otherwise serializes the entire launch map twice on the input thread.
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

function patchRows<T>(previous: readonly T[], incoming: readonly T[], keyOf: (value: T) => string): T[] {
  if (previous === incoming) return previous as T[];
  const previousByKey = new Map(previous.map((value) => [keyOf(value), value] as const));
  const patched = incoming.map((value) => {
    const cached = previousByKey.get(keyOf(value));
    /* A delta carries unchanged rows over by reference; only the rows it
       replaced need comparing. */
    return cached !== undefined && (cached === value || equalValue(cached, value)) ? cached : value;
  });
  return patched.length === previous.length && patched.every((value, index) => value === previous[index])
    ? previous as T[]
    : patched;
}

function parsedFilesData(parsed: FilesResponse | FileEntry[], requestScope: string): FilesData {
  if (Array.isArray(parsed)) {
    return { files: parsed, pinOverlayPaths: [], requestScope, projectCatalog: [], projectAliases: {}, projectDisplayNames: {}, crownedProjects: [], archivedProjects: [], projectCwds: {}, flows: [], pipelines: [], workflows: [], tasks: [], systemHealth: HEALTHY_SYSTEM, conversationAliases: {}, launchRoutes: {}, workLinks: EMPTY_FILES_WORK_LINKS, loaded: true, scopeCertified: true, catalogFailures: 0 };
  }
  return {
    files: parsed.files ?? [],
    pinOverlayPaths: parsed.pinOverlayPaths ?? [],
    requestScope,
    projectCatalog: parsed.projectCatalog ?? [],
    projectAliases: parsed.projectAliases ?? {},
    projectDisplayNames: parsed.projectDisplayNames ?? {},
    crownedProjects: parsed.crownedProjects ?? [],
    archivedProjects: parsed.archivedProjects ?? [],
    projectCwds: parsed.projectCwds ?? {},
    flows: parsed.flows ?? [],
    pipelines: parsed.pipelines ?? [],
    workflows: parsed.workflows ?? [],
    tasks: parsed.tasks ?? [],
    ...(parsed.seatDecisions?.length ? { seatDecisions: parsed.seatDecisions } : {}),
    ...(parsed.secretRequestNotices?.length ? { secretRequestNotices: parsed.secretRequestNotices } : {}),
    pipelinesError: parsed.pipelinesError,
    systemHealth: parsed.systemHealth ?? HEALTHY_SYSTEM,
    conversationAliases: parsed.conversationAliases ?? {},
    launchRoutes: parsed.launchRoutes ?? {},
    workLinks: parsed.workLinks ?? EMPTY_FILES_WORK_LINKS,
    ...(boardWindowOf(parsed.boardWindow) ? { boardWindow: boardWindowOf(parsed.boardWindow) } : {}),
    loaded: true,
    scopeCertified: true,
    catalogFailures: 0,
  };
}

/** A well-formed board window, or nothing: a malformed one omits nothing. */
function boardWindowOf(value: unknown): BoardWindow | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Partial<BoardWindow>;
  if (typeof row.retainedAt !== "string" || !Number.isFinite(Date.parse(row.retainedAt)) || typeof row.textClip !== "number") return undefined;
  const omitted: BoardWindow["omitted"] = {};
  if (row.omitted && typeof row.omitted === "object" && !Array.isArray(row.omitted)) {
    for (const [project, entry] of Object.entries(row.omitted)) {
      const { tasks, set } = (entry ?? {}) as { tasks?: unknown; set?: unknown };
      if (typeof tasks === "number" && Number.isSafeInteger(tasks) && tasks > 0) omitted[project] = { tasks, ...(typeof set === "string" ? { set } : {}) };
    }
  }
  return { retainedAt: row.retainedAt, textClip: row.textClip, omitted };
}

function patchFilesData(previous: FilesData, incoming: FilesData): FilesData {
  return {
    ...incoming,
    files: patchRows(previous.files, incoming.files, (file) => file.path),
    projectCatalog: patchRows(previous.projectCatalog, incoming.projectCatalog, (entry) => entry.project),
    projectAliases: equalValue(previous.projectAliases, incoming.projectAliases)
      ? previous.projectAliases
      : incoming.projectAliases,
    projectDisplayNames: equalValue(previous.projectDisplayNames, incoming.projectDisplayNames)
      ? previous.projectDisplayNames
      : incoming.projectDisplayNames,
    crownedProjects: equalValue(previous.crownedProjects, incoming.crownedProjects)
      ? previous.crownedProjects
      : incoming.crownedProjects,
    archivedProjects: equalValue(previous.archivedProjects, incoming.archivedProjects)
      ? previous.archivedProjects
      : incoming.archivedProjects,
    projectCwds: equalValue(previous.projectCwds, incoming.projectCwds) ? previous.projectCwds : incoming.projectCwds,
    flows: patchRows(previous.flows, incoming.flows, (flow) => flow.id),
    pipelines: patchRows(previous.pipelines, incoming.pipelines, (pipeline) => pipeline.id),
    workflows: patchRows(previous.workflows, incoming.workflows, (workflow) => workflow.id),
    tasks: patchRows(previous.tasks, incoming.tasks, (task) => task.id),
    ...(incoming.seatDecisions ? { seatDecisions: equalValue(previous.seatDecisions, incoming.seatDecisions) ? previous.seatDecisions : incoming.seatDecisions } : {}),
    ...(incoming.secretRequestNotices ? { secretRequestNotices: equalValue(previous.secretRequestNotices, incoming.secretRequestNotices) ? previous.secretRequestNotices : incoming.secretRequestNotices } : {}),
    systemHealth: equalValue(previous.systemHealth, incoming.systemHealth) ? previous.systemHealth : incoming.systemHealth,
    conversationAliases: equalValue(previous.conversationAliases, incoming.conversationAliases)
      ? previous.conversationAliases
      : incoming.conversationAliases,
    launchRoutes: equalValue(previous.launchRoutes, incoming.launchRoutes)
      ? previous.launchRoutes
      : incoming.launchRoutes,
    workLinks: equalValue(previous.workLinks, incoming.workLinks) ? previous.workLinks : incoming.workLinks,
    ...(incoming.boardWindow ? { boardWindow: equalValue(previous.boardWindow, incoming.boardWindow) ? previous.boardWindow : incoming.boardWindow } : {}),
  };
}

/** The rows of `own` that `owned` names and `base` lacks: a scope's own pin
    rows, laid on top of newer rows (#2072). */
function missingPinRows(base: FilesData, own: FilesData, owned: ReadonlySet<string>): FileEntry[] {
  if (!owned.size) return [];
  const present = new Set(base.files.map((file) => file.path));
  return own.files.filter((file) => owned.has(file.path) && !present.has(file.path));
}

/** The stamp a 304 leaves on the representation it confirms: the later of the
    two when they count in one epoch, else the server's. */
function confirmedBuilt(header: FilesBuilt | undefined, stored: FilesBuilt | undefined): FilesBuilt | undefined {
  if (!header) return stored;
  return stored && filesBuiltBefore(header, stored) ? stored : header;
}

/** Restore the exact URL-specific representation certified by a strong ETag.
    Structural patching keeps unchanged row identities without carrying rows
    that only appeared in another request scope. */
function restoreNotModified(current: FilesData, representation: FilesData, requestScope: string): FilesData {
  return patchFilesData(current, { ...representation, requestScope });
}

/** Session-wide stale-while-revalidate cache over the global scan snapshot. */
export function createFilesClientCache(
  fetcher: FilesFetcher,
  hooks: { accessDenied?: (owner?: string) => void; authority?: () => CreationAuthority | null;
    /** A catalog names the reader it was served to, whether or not it is painted. */
    served?: (stamp: string) => void;
    /** `authority` is null only until the reader is asked again: nobody signed out. */
    unsettled?: () => boolean;
    creationStore?: () => FilesSnapshotStore | null } = {},
): FilesClientCache {
  let snapshot = EMPTY;
  // Write health describes the machine now, independently of a scope's row stamp.
  let currentStateWrites: NonNullable<NonNullable<FilesData["systemHealth"]>["storage"]>["writes"];
  let requestedWriteHealth = 0;
  let appliedWriteHealth = 0;
  const healthControllers = new Set<AbortController>();
  const acceptWriteHealth = (writes: typeof currentStateWrites, request: number) => {
    if (!writes || request < appliedWriteHealth) return;
    appliedWriteHealth = request;
    currentStateWrites = writes;
  };
  const writeHealthViews = new WeakMap<FilesData, FilesData>();
  const withStateWrites = (data: FilesData): FilesData => {
    if (!currentStateWrites || data.systemHealth?.storage?.writes === currentStateWrites) return data;
    const held = writeHealthViews.get(data);
    if (held?.systemHealth?.storage?.writes === currentStateWrites) return held;
    const view = { ...data, systemHealth: { ...data.systemHealth,
      storage: { ...data.systemHealth?.storage, incidents: data.systemHealth?.storage?.incidents ?? [], writes: currentStateWrites } } };
    writeHealthViews.set(data, view);
    return view;
  };
  let disposed = false;
  const representations = new Map<string, Representation>();
  const listeners = new Map<
    (data: FilesData, priority?: "background" | "urgent") => void,
    string
  >();
  /* Readers of the newest state whatever scope it arrived in. A scoped
     listener hears only its own URL's answers. */
  const watchers = new Set<() => void>();
  const completionRetries = new Map<string, CompletionRetry>();
  let requestedGeneration = 0;
  let appliedGeneration = 0;
  /* What the server built `snapshot` from (#2072). An answer built from
     earlier state, in any scope, paints nothing: the board only moves
     forward. Unknown means nothing to compare against. */
  let shownBuilt: FilesBuilt | undefined;
  /* The reader the server named with the answer `snapshot` was painted from.
     A restored board has none. */
  let shownServed: string | undefined;
  let requestQueue: Promise<void> = Promise.resolve();
  /* The catalog reads on the wire. One runs at a time and every other waits in
     `requestQueue` behind it, so a read whose reader was replaced is cancelled
     where the replacement happens: an answer nobody may paint, held in its
     headers or its body, must not keep the new reader's board empty. */
  const catalogReads = new Set<AbortController>();
  let authority = hooks.authority?.() ?? null;
  let authorityGeneration = 0;
  let catalogEpoch = 0;
  let reserved = 0;
  let cards: readonly CreationCard[] = EMPTY_CREATIONS;
  let materializedIds: readonly string[] = EMPTY_CREATION_IDS;
  let accessNotice = false;
  const creations = new Map<string, { locator: CreationLocator; card: CreationCard; stored?: Pipeline }>();
  const creationControllers = new Set<AbortController>();
  const reservationControllers = new Set<AbortController>();
  let restoration: CreationLocators | null = null;
  let reconciling: Promise<void> | null = null;
  let creationWrites: Promise<unknown> = Promise.resolve();
  let creationWritePending = false;
  const ownsCreation = (generation: number) => !disposed && generation === authorityGeneration
    && authority !== null && authority.signature === hooks.authority?.()?.signature;
  const publishCreations = () => {
    const ids = [...creations.values()].flatMap(entry => entry.stored ? [entry.stored.id] : []);
    if (ids.length !== materializedIds.length || ids.some((id, index) => id !== materializedIds[index])) materializedIds = ids;
    cards = [...creations.values()].filter(entry => !entry.stored || entry.locator.link).map(entry => entry.card);
    if (accessNotice) cards = [...cards, { id: "", status: "revoked" }];
    composePipelines();
    publish(undefined, "urgent");
  };
  const persistCreations = (add: CreationLocator[], remove: string[], generation = authorityGeneration): Promise<boolean> => {
    const owner = authority?.owner;
    const signature = authority?.signature;
    const store = hooks.creationStore?.();
    if (!owner || !store?.updateCreations || creationWritePending) return Promise.resolve(false);
    creationWritePending = true;
    const write = creationWrites.then(async () => {
      if (!ownsCreation(generation)) return false;
      try { await store.updateCreations!(owner, add, remove, () => ownsCreation(generation), undefined, signature); return ownsCreation(generation); }
      catch { return false; }
    }, () => false).finally(() => { creationWritePending = false; });
    creationWrites = write;
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([write, new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 1500); })])
      .finally(() => clearTimeout(timer));
  };
  const refreshCreationAuthority = () => {
    const next = hooks.authority?.() ?? null;
    if (authority?.signature === next?.signature) return;
    /* The newer catalog already stands. What the earlier reader owns is let go
       once the server says who replaced them. */
    if (!next && hooks.unsettled?.()) return;
    const old = authority;
    authority = next;
    authorityGeneration++;
    for (const controller of catalogReads) controller.abort();
    for (const controller of reservationControllers) controller.abort();
    reserved = 0;
    for (const controller of creationControllers) controller.abort();
    if (old && old.owner !== next?.owner) {
      accessNotice = creations.size > 0;
      creations.clear();
      restoration = null;
      // The store checks ownership before putting and serializes transactions.
      // An owner-scoped clear cannot delete a replacement's snapshot.
      void hooks.creationStore?.()?.clear(old.owner).catch(() => {});
    } else {
      for (const entry of creations.values()) { entry.stored = undefined; entry.card = { id: entry.locator.id, status: "restoring" }; }
    }
    if (old && old.owner === next?.owner) void hooks.creationStore?.()?.clear(old.owner, old.signature).catch(() => {});
    if (old || next) {
      pipelineOverlays.clear();
      taskOverlays.clear();
      clearHydrated();
      spawnedOverlays.clear();
      if (next && shownServed === filesAuthorityStamp(next.owner, next.signature)) {
        /* The server served this very reader these rows already. */
        for (const [url, held] of representations) if (held.served !== shownServed) representations.delete(url);
        composeTasks();
      } else {
        serverPipelines = [];
        serverTasks = [];
        serverWorkLinks = EMPTY.workLinks;
        snapshot = { ...EMPTY };
        representations.clear();
        shownBuilt = undefined;
        shownServed = undefined;
      }
    }
    if (restoration && next) {
      if (restoration.owner === next.owner) for (const locator of restoration.entries) {
        if (!creations.has(locator.id) && creations.size < CREATION_RECEIPT_LIMIT) creations.set(locator.id, { locator, card: { id: locator.id, status: "restoring" } });
      }
      restoration = null;
    }
    publishCreations();
  };
  const restoreCreations = (value: CreationLocators) => {
    if (disposed || !usableCreationLocators(value)) return;
    restoration = value;
    if (authority) {
      if (value.owner === authority.owner) for (const locator of value.entries) {
        if (!creations.has(locator.id) && creations.size < CREATION_RECEIPT_LIMIT) creations.set(locator.id, { locator, card: { id: locator.id, status: "restoring" } });
      }
      restoration = null;
      publishCreations();
    }
  };
  const reserveCreation = (): CreationReservation | null => {
    refreshCreationAuthority();
    if (disposed || !authority || creations.size + reserved >= CREATION_RECEIPT_LIMIT) return null;
    const generation = authorityGeneration;
    reserved++;
    let released = false;
    const controller = new AbortController();
    reservationControllers.add(controller);
    const deadline = performance.now() + CREATION_REQUEST_TIMEOUT_MS;
    const expire = () => controller.abort(new DOMException("Creation response deadline elapsed", "TimeoutError"));
    const timer = setTimeout(expire, CREATION_REQUEST_TIMEOUT_MS);
    const current = () => {
      // A throttled document must also fence a response before its timer runs.
      if (!released && performance.now() >= deadline) expire();
      return !controller.signal.aborted && ownsCreation(generation);
    };
    const release = () => {
      if (released) return;
      if (generation === authorityGeneration) reserved--;
      released = true;
      clearTimeout(timer);
      reservationControllers.delete(controller);
      controller.signal.removeEventListener("abort", release);
    };
    controller.signal.addEventListener("abort", release, { once: true });
    return { signal: controller.signal, current, release, accept: async (pipeline, queuedAt, link) => {
      if (released || !current()) return false;
      const locator = { id: pipeline.id, ...(link ? { link } : {}) };
      const receipt: PipelineCreationReceipt = { id: pipeline.id, project: pipeline.project, title: pipeline.task,
        taskIds: pipeline.taskIds, queuedAt, state: "queued", reason: "store_unavailable" };
      creations.set(pipeline.id, { locator, card: { id: pipeline.id, receipt, status: "accepted", link } });
      publishCreations();
      const persisted = await persistCreations([locator], [], generation);
      if (!current()) return false;
      const entry = creations.get(pipeline.id);
      if (entry && !persisted) { entry.card = { ...entry.card, recoveryUnavailable: true }; publishCreations(); }
      return persisted;
    } };
  };
  const reconcileCreations = (background = false): Promise<void> => {
    refreshCreationAuthority();
    if (disposed || !authority || !creations.size || (background && !listeners.size)) return Promise.resolve();
    if (reconciling) return reconciling;
    const generation = authorityGeneration;
    const pending = [...creations.keys()];
    const run = async () => {
      while (pending.length && ownsCreation(generation)) {
        const id = pending.shift()!;
        const entry = creations.get(id);
        // Retained terminal answers still need current read authority while
        // the catalog omits them, including revocation in another client.
        if (!entry) continue;
        const storedAtRead = entry.stored;
        const controller = new AbortController();
        creationControllers.add(controller);
        const timer = setTimeout(() => controller.abort(), 5000);
        let onAbort!: () => void;
        const aborted = new Promise<never>((_, reject) => {
          onAbort = () => reject(new DOMException("creation read aborted", "AbortError"));
          controller.signal.addEventListener("abort", onAbort, { once: true });
        });
        try {
          const read = async () => {
            const response = await fetcher(`/api/pipelines/${encodeURIComponent(id)}`, { cache: "no-store", signal: controller.signal });
            if (!ownsCreation(generation) || controller.signal.aborted || creations.get(id) !== entry) return;
            if (response.status === 401 || response.status === 403) {
              accessNotice = true;
              creations.delete(id);
              void persistCreations([], [id]);
              publishCreations();
              return;
            }
            const body = await response.json();
            if (!ownsCreation(generation) || controller.signal.aborted || creations.get(id) !== entry || entry.stored !== storedAtRead) return;
            if (response.ok && body.pipeline?.id === id && typeof body.pipeline.project === "string") {
              entry.stored = body.pipeline as Pipeline;
              if (entry.locator.link) {
                const link = entry.locator.link;
                if (entry.stored.workLinks?.some(stored => `${stored.repository}#${stored.number}`.toLowerCase() === link.attachLink.toLowerCase())) {
                  entry.locator = { id };
                  void persistCreations([entry.locator], []);
                } else entry.card = { id, receipt: { id, project: entry.stored.project, title: entry.stored.task,
                  taskIds: entry.stored.taskIds ?? [], queuedAt: entry.stored.createdAt, state: "queued", reason: "store_unavailable" },
                  status: "linkPending", link };
              }
            } else {
              const receipt = body.queuedCreation as PipelineCreationReceipt | undefined;
              if (response.status !== 404 || !receipt || receipt.id !== id || !receipt.project
                || typeof receipt.title !== "string" || !Array.isArray(receipt.taskIds)
                || !["queued", "refused"].includes(receipt.state)
                || body.code !== (receipt.state === "queued" ? "pipeline_queued" : "pipeline_creation_refused")) throw new Error("creation status unavailable");
              entry.card = { ...entry.card, receipt, link: entry.locator.link,
                status: receipt.state === "refused" ? "refused" : "lagging" };
            }
            if (entry.card.recoveryUnavailable) {
              const saved = await persistCreations([entry.locator], [], generation);
              if (!ownsCreation(generation) || controller.signal.aborted || creations.get(id) !== entry) return;
              if (saved) entry.card = { ...entry.card, recoveryUnavailable: false };
            }
            publishCreations();
          };
          await Promise.race([read(), aborted]);
        } catch {
          if (ownsCreation(generation) && creations.get(id) === entry) {
            entry.card = { ...entry.card, status: "unavailable" };
            publishCreations();
          }
        } finally {
          clearTimeout(timer);
          controller.signal.removeEventListener("abort", onAbort);
          creationControllers.delete(controller);
        }
      }
    };
    reconciling = Promise.all([run(), run()]).then(() => {}).finally(() => { reconciling = null; });
    return reconciling;
  };
  const dismissingCreations = new Set<string>();
  const dismissCreation = async (id: string) => {
    refreshCreationAuthority();
    const entry = creations.get(id);
    const generation = authorityGeneration;
    if (entry?.card.status !== "refused" || dismissingCreations.has(id)) return;
    dismissingCreations.add(id);
    try {
      const saved = await persistCreations([], [id], generation);
      if (!ownsCreation(generation) || creations.get(id) !== entry) return;
      if (saved) creations.delete(id);
      else entry.card = { ...entry.card, recoveryUnavailable: true };
      publishCreations();
    } finally { dismissingCreations.delete(id); }
  };
  const attachingLinks = new Set<string>();
  const attachCreationLink = async (id: string): Promise<string | null> => {
    const entry = creations.get(id);
    const generation = authorityGeneration;
    if (!entry?.stored || !entry.locator.link || attachingLinks.has(id) || !ownsCreation(generation)) return null;
    attachingLinks.add(id);
    try {
      // Read the original ID before every manual retry: the previous PATCH
      // may have completed even when its acknowledgement was lost.
      entry.stored = undefined;
      await reconcileCreations();
      if (!ownsCreation(generation) || creations.get(id) !== entry || !entry.stored || !entry.locator.link) return null;
      const { attachDraftLink } = await import("@/components/pipelines/pipelineModel");
      if (!ownsCreation(generation)) return null;
      const failure = await attachDraftLink(id, entry.locator.link, () => ownsCreation(generation));
      if (!ownsCreation(generation)) return null;
      if (!failure) {
        entry.locator = { id };
        await persistCreations([entry.locator], [], generation);
        if (ownsCreation(generation)) publishCreations();
      }
      return failure;
    } finally { attachingLinks.delete(id); }
  };
  /* Locally patched pipelines (issue #221 instant stage mutations): each entry
     shadows the server row until a scan that was REQUESTED after the mutation
     confirmed (`minGeneration`) arrives — an in-flight stale scan can never
     roll an applied edit back. `pipeline: null` hides a locally deleted draft. */
  const pipelineOverlays = new Map<string, { pipeline: Pipeline | null; minGeneration: number }>();
  let serverPipelines: readonly Pipeline[] = EMPTY.pipelines;
  /* Task rows the client learned of outside the scan (#1836): a lane the
     server admitted and pushed with an attention request, whose card the
     board must draw before the fourteen-second corpus scan carries it. Same
     lifetime rule as a confirmed pipeline echo — the first complete scan
     requested after the apply is authoritative and retires the row. */
  const taskOverlays = new Map<string, { task: BoardTask; minGeneration: number }>();
  let serverTasks: readonly BoardTask[] = EMPTY.tasks;
  /* The catalog's own resolved links, before an opened older task adds its. */
  let serverWorkLinks: FilesWorkLinks = EMPTY.workLinks;
  /* Freshly admitted launch conversations (issue #919), keyed by their
     `spawn:<launchId>` path. Composed under the server rows: any row the server
     carries for the same path or the same conversation wins, so the transcript
     merging in later never duplicates the overlay and never reorders around it.
     An overlay retires once a fetched scan confirms its conversation; until
     then it survives every stale snapshot, so a dead or reconnecting feed can
     only delay the confirmation, never orphan the launch. */
  const spawnedOverlays = new Map<string, FileEntry>();
  const SPAWNED_OVERLAY_CAP = 8;
  /* Consecutive failed `/api/files` attempts (issue #696). It lives beside the
     snapshot rather than inside it: a failure produces no new representation,
     so it has to be composed onto whatever each scope last certified. */
  let catalogFailures = 0;
  let failingSince: number | undefined;
  /* Kept silently on every success, published only once failures start, so a
     healthy poll never re-renders anything for it. */
  let lastSuccessAt: number | null = null;

  const withCatalogFailures = (data: FilesData): FilesData => {
    if (catalogFailures === 0) {
      return data.catalogFailures === 0 && data.failingSince === undefined
        ? data
        : { ...data, catalogFailures: 0, failingSince: undefined, lastSuccessAt: undefined };
    }
    return data.catalogFailures === catalogFailures && data.failingSince === failingSince
      ? data
      : { ...data, catalogFailures, failingSince, lastSuccessAt };
  };

  /* Full records an opened card read (docs/design/board-cold-load-summary.md,
     "Card open"): at most HYDRATED_LIMIT of each kind, least recently read
     first out. A summary row is shown as its full record exactly while both
     carry the same revision; a newer summary row displaces it. Cleared with
     the rest of the cache on a principal change. */
  type HydratedTask = { task: BoardTask; insert: boolean; workLinks?: ResolvedWorkLinks;
    /** For a row the catalog does not carry: its project's omitted set when
        the server last answered it ({@link omittedMark}). */
    mark?: string };
  const hydratedTasks = new Map<string, HydratedTask>();
  // A mounted detail reader may outlive the LRU entry it requested.
  // Re-arm only on explicit retry or a replacement projection.
  const evicted = new WeakSet<Pipeline | BoardTask>();
  const hydratedPipelines = new Map<string, { pipeline: Pipeline; revision: string }>();
  const mergedTasks = new WeakMap<BoardTask, { full: BoardTask; merged: BoardTask }>();
  const mergedPipelines = new WeakMap<Pipeline, { full: Pipeline; merged: Pipeline }>();
  const taskReads = new Map<string, Promise<RecordResult>>();
  const pipelineReads = new Map<string, Promise<boolean | "overtaken">>();
  /* Bumped on every change to either map: a composition with no other
     overlay is reused while its source rows and this version stand, so an
     opened card does not make every publish re-derive the board. */
  let hydratedVersion = 0;
  let hydratedTaskMemo: { source: readonly BoardTask[]; version: number; fence: string; rows: BoardTask[] } | null = null;
  let hydratedPipelineMemo: { source: readonly Pipeline[]; version: number; rows: Pipeline[] } | null = null;
  const clearHydrated = () => {
    catalogEpoch++;
    hydratedTasks.clear();
    hydratedPipelines.clear();
    hydratedVersion += 1;
  };
  const remember = <V>(map: Map<string, V>, id: string, value: V, rows: readonly (BoardTask | Pipeline)[]) => {
    map.delete(id);
    map.set(id, value);
    if (map.size > HYDRATED_LIMIT) {
      const oldest = map.keys().next().value!;
      map.delete(oldest);
      const source = rows.find(row => row.id === oldest);
      if (source) evicted.add(source);
    }
    hydratedVersion += 1;
  };
  const revisionOf = (row: unknown): string | undefined => (row as { revision?: unknown } | null)?.revision as string | undefined;

  const hydratedTaskRow = (task: BoardTask): BoardTask => {
    const entry = hydratedTasks.get(task.id);
    if (!entry || !task.omitted || revisionOf(entry.task) === undefined || revisionOf(entry.task) !== revisionOf(task)) return task;
    const cached = mergedTasks.get(task);
    if (cached?.full === entry.task) return cached.merged;
    /* The summary's own derivations stay: the project its catalog remapped,
       the status finished work projected, the review summary it read. */
    const full = entry.task;
    const merged: BoardTask = { ...full, ...task, details: full.details, note: full.note, summary: full.summary };
    if (task.omitted.assignments) {
      const positions = task.omitted.positions;
      if (!positions || positions.length !== task.assignments.length) return task;
      merged.assignments = [...full.assignments];
      task.assignments.forEach((row, index) => { merged.assignments[positions[index]!] = row; });
      merged.doneAdmissions = full.doneAdmissions;
    }
    if (task.prototypeReview) merged.prototypeReview = task.prototypeReview;
    else delete merged.prototypeReview;
    delete merged.omitted;
    mergedTasks.set(task, { full: entry.task, merged });
    return merged;
  };

  const hydratedPipelineRow = (pipeline: Pipeline): Pipeline => {
    const entry = hydratedPipelines.get(pipeline.id);
    if (!entry || !pipeline.omitted || !pipeline.boardRevision || entry.revision !== pipeline.boardRevision) return pipeline;
    const cached = mergedPipelines.get(pipeline);
    if (cached?.full === entry.pipeline) return cached.merged;
    const full = entry.pipeline;
    const runs = new Map(full.runs.map(run => [run.stageId, run]));
    const merged: Pipeline = {
      ...full, ...pipeline,
      stages: full.stages, spec: full.spec, cursor: full.cursor, delivery: full.delivery,
      graphEdits: full.graphEdits, decisionAnswers: full.decisionAnswers, stageReports: full.stageReports,
      runs: pipeline.runs.map(run => {
        const attempts = new Map(runs.get(run.stageId)?.attempts.map(attempt => [attempt.n, attempt]));
        return { ...run, attempts: run.attempts.map(projected => {
          const stored = attempts.get(projected.n);
          return stored ? { ...stored, agentPath: projected.agentPath } : projected;
        }) };
      }),
    };
    delete merged.omitted;
    // The stage editor needs the revision that supplied the editable prompt.
    mergedPipelines.set(pipeline, { full: entry.pipeline, merged });
    return merged;
  };

  const withHydratedTasks = (tasks: readonly BoardTask[]): readonly BoardTask[] => {
    if (!hydratedTasks.size) return tasks;
    const present = new Set<string>();
    const rows = tasks.map((task) => { present.add(task.id); return hydratedTaskRow(task); });
    /* A task the summary left out that a link or a restored screen asked
       for: this document treats it as carried, while its answer stands. */
    for (const [id, entry] of hydratedTasks) if (entry.insert && !present.has(id) && insertedStands(entry)) rows.push(entry.task);
    return rows;
  };

  // tasksWithOverlays preserves the server rows in order, then appends
  // each extra id once, even when both a link and Show supplied the task.
  let windowMemo: { source: BoardWindow; tasks: readonly BoardTask[]; value: BoardWindow } | undefined;
  const readBoardWindow = () => {
    const { boardWindow: source, tasks } = snapshot;
    if (!source || tasks.length === serverTasks.length) return source;
    if (windowMemo?.source === source && windowMemo.tasks === tasks) return windowMemo.value;
    let value = source;
    const before = Date.parse(source.retainedAt);
    for (let index = serverTasks.length; index < tasks.length; index++) {
      const task = tasks[index];
      if (task.status !== "done" || !(Date.parse(task.doneAt ?? task.updatedAt) < before)) continue;
      const count = value.omitted[task.project]?.tasks;
      if (!count) continue;
      if (value === source) value = { ...source, omitted: { ...source.omitted } };
      value.omitted[task.project] = { ...value.omitted[task.project], tasks: count - 1 };
    }
    windowMemo = { source, tasks, value };
    return value;
  };

  const pipelinesWithOverlays = (pipelines: readonly Pipeline[]): Pipeline[] => {
    if (hydratedPipelines.size && !pipelineOverlays.size && !creations.size) {
      if (hydratedPipelineMemo?.source === pipelines && hydratedPipelineMemo.version === hydratedVersion) return hydratedPipelineMemo.rows;
      const rows = pipelines.map(hydratedPipelineRow);
      hydratedPipelineMemo = { source: pipelines, version: hydratedVersion, rows };
      return rows;
    }
    if (hydratedPipelines.size) pipelines = pipelines.map(hydratedPipelineRow);
    const extra = [...creations.values()].flatMap(entry => entry.stored && !pipelines.some(pipeline => pipeline.id === entry.stored!.id) ? [entry.stored] : []);
    if (extra.length) pipelines = [...pipelines, ...extra];
    if (!pipelineOverlays.size) return [...pipelines];
    const seen = new Set<string>();
    const composed = pipelines.flatMap((pipeline) => {
      const entry = pipelineOverlays.get(pipeline.id);
      if (!entry) return [pipeline];
      seen.add(pipeline.id);
      if (!entry.pipeline) return [];
      /* Only the board's projection says who answers a lane. A PATCH echo of a
         lane that still stands on the same wait keeps that answer, so it does
         not ask the operator until the next scan; the stamp names its exact
         wait, and `laneRouteNow` ignores it once the lane moved on. */
      if (pipeline.attentionRoute && !entry.pipeline.attentionRoute) entry.pipeline = { ...entry.pipeline, attentionRoute: pipeline.attentionRoute };
      /* The same holds for the left-out tasks the lane's conversations link. */
      if (pipeline.boardLinkedTaskIds && entry.pipeline.boardLinkedTaskIds !== pipeline.boardLinkedTaskIds) entry.pipeline = { ...entry.pipeline, boardLinkedTaskIds: pipeline.boardLinkedTaskIds };
      return [entry.pipeline];
    });
    for (const [id, entry] of pipelineOverlays) {
      if (!seen.has(id) && entry.pipeline) composed.push(entry.pipeline);
    }
    return composed;
  };

  const tasksWithOverlays = (tasks: readonly BoardTask[]): BoardTask[] => {
    if (hydratedTasks.size && !taskOverlays.size) {
      const fence = insertedFence();
      if (hydratedTaskMemo?.source === tasks && hydratedTaskMemo.version === hydratedVersion && hydratedTaskMemo.fence === fence) return hydratedTaskMemo.rows;
      const rows = [...withHydratedTasks(tasks)];
      hydratedTaskMemo = { source: tasks, version: hydratedVersion, fence, rows };
      return rows;
    }
    tasks = withHydratedTasks(tasks);
    if (!taskOverlays.size) return [...tasks];
    const seen = new Set<string>();
    const composed = tasks.map((task) => {
      const entry = taskOverlays.get(task.id);
      if (!entry) return task;
      seen.add(task.id);
      return entry.task;
    });
    for (const [id, entry] of taskOverlays) {
      if (!seen.has(id)) composed.push(entry.task);
    }
    return composed;
  };

  /* Which older tasks the catalog left out of one project, as one string: the
     server's fingerprint of the set, so it moves exactly when a task leaves,
     joins or changes, and an unrelated update leaves it standing. A catalog
     that sends no fingerprint gives no such proof, so there every accepted
     body counts as a change. */
  type Omission = { window: BoardWindow | undefined; epoch: number };
  const omission = (): Omission => ({ window: snapshot.boardWindow, epoch: catalogEpoch });
  const omittedMark = (project: string, { window, epoch }: Omission = omission()): string => {
    const entry = window?.omitted[project];
    if (entry?.set) return entry.set;
    return window && !entry ? "" : `${entry?.tasks ?? "?"}@${epoch}`;
  };
  const omittedMarks = (projects?: readonly string[]): string => {
    const at = omission();
    const ids = projects ?? Object.keys(at.window?.omitted ?? {}).sort();
    return JSON.stringify(at.window ? ids.map(project => [project, omittedMark(project, at)]) : at.epoch);
  };
  /* An opened older task and its links are drawn only while its project's
     omitted set is the one its last answer was read under. Once an accepted
     catalog replaces that set, the record proves nothing about who may read
     the task now: it stays out of every scope until a current read confirms
     it, however long that read takes and however it ends. */
  const insertedStands = (entry: HydratedTask): boolean => entry.mark === omittedMark(entry.task.project);
  /** Which opened older tasks stand, in the map's order: a composition is
      reused only while this and the map's version are what it was built from. */
  const insertedFence = (): string => {
    let fence = "";
    for (const entry of hydratedTasks.values()) if (entry.insert) fence += insertedStands(entry) ? "1" : "0";
    return fence;
  };

  /* An older task opened by id has no row in the catalog's link map: the
     links its read answered stand in until the catalog carries the task. Every
     scope composes them, so the publish that shows the task shows its links. */
  const workLinksMemo = new WeakMap<FilesWorkLinks, { version: number; fence: string; value: FilesWorkLinks }>();
  const withHydratedWorkLinks = (links: FilesWorkLinks): FilesWorkLinks => {
    const held = workLinksMemo.get(links);
    const fence = insertedFence();
    if (held?.version === hydratedVersion && held.fence === fence) return held.value;
    const extra = [...hydratedTasks].flatMap(([id, entry]) => entry.insert && entry.workLinks && !links.tasks[id] && insertedStands(entry) ? [[id, entry.workLinks] as const] : []);
    const value = extra.length ? { ...links, tasks: { ...links.tasks, ...Object.fromEntries(extra) } } : links;
    workLinksMemo.set(links, { version: hydratedVersion, fence, value });
    return value;
  };

  const withPipelineOverlays = (data: FilesData): FilesData => {
    /* No overlay of either kind: the representation itself is the answer,
       identity intact, so a consumer reading an unchanged scope sees an
       unchanged object. */
    if (!pipelineOverlays.size && !taskOverlays.size && !creations.size && !hydratedTasks.size && !hydratedPipelines.size) return data;
    return {
      ...data,
      ...(pipelineOverlays.size || creations.size || hydratedPipelines.size ? { pipelines: pipelinesWithOverlays(data.pipelines) } : {}),
      ...(taskOverlays.size || hydratedTasks.size ? { tasks: tasksWithOverlays(data.tasks) } : {}),
      ...(hydratedTasks.size ? { workLinks: withHydratedWorkLinks(data.workLinks) } : {}),
    };
  };

  const withSpawnedOverlays = (data: FilesData): FilesData => {
    if (!spawnedOverlays.size) return data;
    const extra = [...spawnedOverlays.values()].filter((entry) =>
      !data.files.some((file) => file.path === entry.path
        || (entry.conversationId !== undefined && file.conversationId === entry.conversationId)));
    return extra.length ? { ...data, files: [...data.files, ...extra] } : data;
  };

  /** Retire every overlay a fetched scan confirms: the server now carries the
      conversation (its `spawn:` projection, its materialized transcript, or at
      minimum the durable launch route), so the feed is authoritative again. */
  const retireConfirmedSpawnOverlays = (data: FilesData) => {
    for (const [overlayPath, entry] of spawnedOverlays) {
      const confirmed = data.launchRoutes[overlayPath] !== undefined
        || data.files.some((file) => file.path === overlayPath
          || (entry.conversationId !== undefined && file.conversationId === entry.conversationId));
      if (confirmed) spawnedOverlays.delete(overlayPath);
    }
  };

  /* A scope with no representation yet — a deep-link pin that was just
     requested — is answered with the freshest certified snapshot of ANY scope,
     re-labelled for the requested URL and marked uncertified (#1432). Before
     this the answer was the empty placeholder: every `#c=` open blanked the
     files feed, dropped the board to its skeleton and rebuilt every card, twice
     (once for the id pin, once for the path pin), before the pinned fetch even
     landed. Memoised on the snapshot so an unchanged stand-in keeps its
     identity across renders. */
  /* The newest rows without any pin: the global representation when it is
     as new as the screen, else the snapshot minus the rows only ITS pin
     admitted — a pin-only row belongs to the request that asked for it and
     must never leak into another scope. Memoised on its sources. */
  let unpinned: { snapshot: FilesData; global: FilesData | undefined; data: FilesData } | null = null;
  const newestUnpinned = (): FilesData => {
    const global = representations.get(filesApiUrl());
    const globalData = global && !filesBuiltSuperseded(global.built, shownBuilt) ? global.data : undefined;
    if (unpinned && unpinned.snapshot === snapshot && unpinned.global === globalData) return unpinned.data;
    /* A restored snapshot stands in too, still flagged `cached`. */
    const base = globalData ?? snapshot;
    const pinOnly = new Set(base.pinOverlayPaths);
    const data = pinOnly.size
      ? { ...base, files: base.files.filter((file) => !pinOnly.has(file.path)), pinOverlayPaths: [] }
      : base;
    unpinned = { snapshot, global: globalData, data };
    return data;
  };

  let standIn: { source: FilesData; requestScope: string; data: FilesData } | null = null;
  const standInFor = (requestScope: string): FilesData => {
    const base = newestUnpinned();
    if (standIn && standIn.source === base && standIn.requestScope === requestScope) return standIn.data;
    standIn = { source: base, requestScope, data: { ...base, pinOverlayPaths: [], requestScope, scopeCertified: false } };
    return standIn.data;
  };

  /* A scope whose own representation is older than the screen (#2072) — the
     conversation the phone opened minutes ago, or the board left while a pin
     moved ahead — shows the newest rows, with its own pin-only rows on top.
     Its old rows never come back. */
  const forwardFor = (requestScope: string, own: Representation): FilesData => {
    const base = newestUnpinned();
    if (own.forward?.base === base) return own.forward.data;
    const pinRows = missingPinRows(base, own.data, new Set(own.data.pinOverlayPaths));
    const data = !pinRows.length && base.requestScope === requestScope
      ? base
      : {
          ...base,
          files: pinRows.length ? [...base.files, ...pinRows] : base.files,
          pinOverlayPaths: pinRows.map((file) => file.path),
          requestScope,
          scopeCertified: own.data.scopeCertified,
        };
    own.forward = { base, data };
    return data;
  };

  const scopeRows = (requestScope: string): FilesData => {
    const own = representations.get(requestScope);
    if (own) return filesBuiltSuperseded(own.built, shownBuilt) ? forwardFor(requestScope, own) : own.data;
    if (snapshot.requestScope === requestScope) return snapshot;
    return snapshot.loaded || snapshot.cached ? standInFor(requestScope) : { ...EMPTY, requestScope };
  };

  const exactScopeRepresentation = (requestScope: string): FilesData =>
    withStateWrites(withCatalogFailures(withPipelineOverlays(withSpawnedOverlays(scopeRows(requestScope)))));

  const exactScopeSnapshot = (pinnedPath?: string | null): FilesData =>
    exactScopeRepresentation(filesApiUrl(undefined, pinnedPath));

  const publish = (
    requestScope?: string,
    priority: "background" | "urgent" = "background",
  ) => {
    if (disposed) return;
    for (const [listener, scope] of listeners) {
      if (requestScope !== undefined) {
        if (requestScope === scope) listener(withStateWrites(withCatalogFailures(withSpawnedOverlays(snapshot))), priority);
        continue;
      }
      listener(exactScopeRepresentation(scope), priority);
    }
    for (const watcher of watchers) watcher();
  };

  /* Every settled `/api/files` attempt lands here. The count is the only thing
     that lets a consumer tell a failed fetch from an idle installation. */
  const noteCatalogOutcome = (ok: boolean) => {
    if (disposed) return;
    if (ok) lastSuccessAt = Date.now();
    const next = ok ? 0 : catalogFailures + 1;
    if (next === catalogFailures) return;
    if (catalogFailures === 0) failingSince = Date.now();
    if (next === 0) failingSince = undefined;
    catalogFailures = next;
    publish(undefined, "urgent");
  };

  const hasSubscriber = (requestScope: string): boolean =>
    [...listeners.values()].some((scope) => scope === requestScope);

  const cancelCompletionRetry = (requestScope: string) => {
    const retry = completionRetries.get(requestScope);
    if (!retry) return;
    completionRetries.delete(requestScope);
    retry.phase = "canceled";
    if (retry.timer !== undefined) clearTimeout(retry.timer);
    retry.controller?.abort();
  };

  const ownsCompletionRetry = (requestScope: string, retry: CompletionRetry): boolean =>
    retry.phase !== "canceled"
    && completionRetries.get(requestScope) === retry
    && hasSubscriber(requestScope);

  const composePipelines = () => {
    snapshot = { ...snapshot, pipelines: pipelinesWithOverlays(serverPipelines) };
  };

  const composeTasks = () => {
    const workLinks = withHydratedWorkLinks(serverWorkLinks);
    snapshot = { ...snapshot, tasks: tasksWithOverlays(serverTasks), ...(workLinks === snapshot.workLinks ? {} : { workLinks }) };
  };

  /** A completed server snapshot from `generation` reflects every overlay whose
      minGeneration it reaches — those overlays retire; younger ones re-apply. */
  const settleServerPipelines = (generation: number, complete: boolean) => {
    serverPipelines = snapshot.pipelines;
    serverTasks = snapshot.tasks;
    serverWorkLinks = snapshot.workLinks;
    if (complete) {
      const materialized = [...creations.keys()].filter(id => !creations.get(id)?.locator.link && serverPipelines.some(pipeline => pipeline.id === id));
      if (materialized.length) {
        for (const id of materialized) creations.get(id)!.stored = serverPipelines.find(pipeline => pipeline.id === id);
        cards = [...creations.values()].filter(entry => !entry.stored || entry.locator.link).map(entry => entry.card);
        // The locator is retired only after its certified raw catalog is saved.
        const global = certifiedGlobal();
        if (!creationWritePending && global && servedTo(global, authority) && materialized.every(id => (global.raw.pipelines as Pipeline[] | undefined)?.some(pipeline => pipeline.id === id))) {
          const store = hooks.creationStore?.();
          const generation = authorityGeneration;
          creationWritePending = true;
          creationWrites = creationWrites.then(async () => {
            if (!ownsCreation(generation) || !store?.updateCreations) return;
            if (global.raw.secretRequestNotices) return;
            await store.updateCreations(authority!.owner, [], materialized, () => ownsCreation(generation),
              { authority: authority!, version: FILES_SNAPSHOT_VERSION, savedAt: Date.now(), etag: global.etag, text: catalogText(global.raw) }, authority!.signature);
            if (!ownsCreation(generation)) return;
            for (const id of materialized) creations.delete(id);
            publishCreations();
          }).catch(() => {}).finally(() => { creationWritePending = false; });
        }
      }
      for (const [id, entry] of pipelineOverlays) {
        if (entry.minGeneration <= generation) pipelineOverlays.delete(id);
      }
      for (const [id, entry] of taskOverlays) {
        if (entry.minGeneration <= generation) taskOverlays.delete(id);
      }
    }
    if (pipelineOverlays.size || creations.size || hydratedPipelines.size) composePipelines();
    if (taskOverlays.size || hydratedTasks.size) composeTasks();
  };

  const trimRepresentations = () => {
    while (representations.size > 8) {
      const evictable = [...representations.keys()].find((url) => !hasSubscriber(url));
      if (evictable === undefined) break;
      representations.delete(evictable);
    }
  };

  const rememberRepresentation = (url: string, data: FilesData, etag?: string, raw?: RawFilesResponse, built?: FilesBuilt, served?: string) => {
    representations.delete(url);
    representations.set(url, { data, etag, raw, built, served });
    trimRepresentations();
  };

  /* An answer built from older state than the screen paints nothing (#2072).
     The scope keeps it as the server's representation — its ETag is what the
     next conditional request names — and shows the newest rows with its own
     pin rows; its listeners hear only if that changed what they see. */
  const refuseOlder = (url: string, data: FilesData, etag: string | undefined, raw: RawFilesResponse | undefined, built: FilesBuilt | undefined, served: string | undefined, healthRequest?: number): FilesData => {
    const before = exactScopeRepresentation(url);
    if (healthRequest !== undefined) acceptWriteHealth(data.systemHealth?.storage?.writes, healthRequest);
    const previous = representations.get(url);
    rememberRepresentation(url, data, etag, raw, built, served);
    /* A 304 confirming the same old rows keeps the view it already had. */
    if (previous?.data === data && previous.forward) representations.get(url)!.forward = previous.forward;
    const after = exactScopeRepresentation(url);
    if (after !== before && !disposed) {
      for (const [listener, scope] of listeners) {
        if (scope === url) listener(exactScopeRepresentation(url), "background");
      }
    }
    return exactScopeRepresentation(url);
  };

  /* The raw representation keeps the published rows (JSON-equal to what the
     server sent) instead of a second copy of every row. */
  const rawSharingRows = (parsed: RawFilesResponse, data: FilesData): RawFilesResponse => ({
    ...parsed,
    ...(Array.isArray(parsed.files) ? { files: data.files } : {}),
    ...(Array.isArray(parsed.projectCatalog) ? { projectCatalog: data.projectCatalog } : {}),
    ...(Array.isArray(parsed.flows) ? { flows: data.flows } : {}),
    ...(Array.isArray(parsed.pipelines) ? { pipelines: data.pipelines } : {}),
    ...(Array.isArray(parsed.workflows) ? { workflows: data.workflows } : {}),
    ...(Array.isArray(parsed.tasks) ? { tasks: data.tasks } : {}),
    ...(parsed.launchRoutes ? { launchRoutes: data.launchRoutes } : {}),
  });

  const legacyScopes = new Set<string>();

  const performRevalidate = async (
    pinnedPath?: string | null,
    revision?: number,
    requiredGeneration?: number,
    logicalGeneration?: number,
    completionRetryAttempt = 0,
    completionRetry?: CompletionRetry,
    signal?: AbortSignal,
  ): Promise<FilesData> => {
    try {
      let result: FilesData;
      try {
        result = await runRevalidate(pinnedPath, revision, requiredGeneration, logicalGeneration, completionRetryAttempt, completionRetry, signal);
      } catch (error) {
        if (!(error instanceof FilesDeltaMismatch)) throw error;
        /* The delta did not fit what this tab certified. Forget the base and
           take one full representation instead of guessing. */
        const stale = representations.get(filesApiUrl(undefined, pinnedPath));
        if (stale) stale.raw = undefined;
        legacyScopes.add(filesApiUrl(undefined, pinnedPath));
        if (legacyScopes.size > 32) legacyScopes.delete(legacyScopes.values().next().value!);
        result = await runRevalidate(pinnedPath, revision, requiredGeneration, logicalGeneration, completionRetryAttempt, completionRetry, signal);
      }
      noteCatalogOutcome(true);
      void reconcileCreations(true);
      return result;
    } catch (error) {
      /* An aborted in-flight request was superseded by a newer one — that is
         not the server failing, so it must not degrade the catalog state. */
      if (!isAbortError(error)) noteCatalogOutcome(false);
      throw error;
    }
  };

  /** One catalog read under its own controller: the caller's signal reaches it,
      and so does a change of reader (`catalogReads`). */
  const runRevalidate = async (
    pinnedPath?: string | null,
    revision?: number,
    requiredGeneration?: number,
    logicalGeneration?: number,
    completionRetryAttempt = 0,
    completionRetry?: CompletionRetry,
    externalSignal?: AbortSignal,
  ): Promise<FilesData> => {
    const read = new AbortController();
    const forward = () => read.abort(externalSignal?.reason);
    if (externalSignal?.aborted) forward();
    else externalSignal?.addEventListener("abort", forward, { once: true });
    catalogReads.add(read);
    try {
      return await readCatalog(read, pinnedPath, revision, requiredGeneration, logicalGeneration, completionRetryAttempt, completionRetry);
    } finally {
      catalogReads.delete(read);
      externalSignal?.removeEventListener("abort", forward);
    }
  };

  const readCatalog = async (
    read: AbortController,
    pinnedPath: string | null | undefined,
    revision: number | undefined,
    requiredGeneration: number | undefined,
    logicalGeneration: number | undefined,
    completionRetryAttempt: number,
    completionRetry: CompletionRetry | undefined,
  ): Promise<FilesData> => {
    if (disposed) return snapshot;
    const accessGeneration = authorityGeneration;
    const url = filesApiUrl(undefined, pinnedPath);
    if (completionRetry) {
      if (!ownsCompletionRetry(url, completionRetry)) return snapshot;
      /* Queued before the tab hid: park instead of fetching. */
      if (hiddenTrafficSuspended()) throw new ParkedRetry("completion retry parked while hidden");
      completionRetry.phase = "active";
      completionRetry.controller = new AbortController();
    }
    const generation = ++requestedGeneration;
    const healthRequest = ++requestedWriteHealth;
    const representation = representations.get(url);
    /* Only a tab holding the server's exact representation can apply a delta
       to it; otherwise the conditional request asks for the whole body. */
    const headers = filesRequestHeaders(representation?.etag ?? "", revision, requiredGeneration, Boolean(representation?.raw));
    const requestHeaders = { ...headers, ...(!legacyScopes.has(url) ? {
      [BOARD_PROTOCOL_HEADER]: "2",
      ...(typeof representation?.raw?.boardScope === "string" ? { [BOARD_SCOPE_HEADER]: representation.raw.boardScope } : {}),
    } : {}) };
    /* A retry's own controller (its cancellation) ends this read as well; it
       lives no longer than the read, so its listener needs no removal. */
    const retrySignal = completionRetry?.controller?.signal;
    retrySignal?.addEventListener("abort", () => read.abort(retrySignal.reason), { once: true });
    const init = { headers: requestHeaders, signal: read.signal };
    const release = (late: Response) => { void late.body?.cancel().catch(() => {}); };
    /* A read cancelled because its reader was replaced answers what the cache
       holds now, as an answer that arrived for the earlier reader does. Any
       other cancellation is the caller's and reaches it as the abort it is. */
    const superseded = () => disposed || accessGeneration !== authorityGeneration;
    let response: Response;
    try {
      response = await settledOrAborted(fetcher(url, init), read.signal, release);
    } catch (error) {
      if (superseded()) return snapshot;
      throw error;
    } finally {
      if (completionRetry) completionRetry.controller = undefined;
    }
    if (superseded()) {
      // Release an unread body when authority changes while headers arrive.
      // Cancellation must not hold the catalog queue if the transport stalls.
      release(response);
      return snapshot;
    }
    if (completionRetry && !ownsCompletionRetry(url, completionRetry)) return snapshot;
    const servedGeneration = responseGeneration(response, "x-llv-files-generation");
    const targetGeneration = responseGeneration(response, "x-llv-files-target-generation");
    const projectionState = response.headers.get("x-llv-files-projection-cache");
    const serverBootstrap = projectionState === "bootstrap";
    const projectionIncomplete = serverBootstrap || projectionState === "stale";
    const completionTargetGeneration = targetGeneration ?? servedGeneration ?? requiredGeneration;
    const generationIncomplete = completionTargetGeneration !== undefined && (
      projectionIncomplete || (servedGeneration !== undefined
      && targetGeneration !== undefined
      && servedGeneration < targetGeneration)
    );
    const protocol = response.headers.get(BOARD_PROTOCOL_HEADER);
    if (protocol !== null && protocol !== "2") throw new FilesDeltaMismatch("unsupported board protocol");
    const served = response.headers.get(FILES_AUTHORITY_HEADER) ?? undefined;
    if (served && (response.ok || response.status === 304)) hooks.served?.(served);
    if (response.status === 304) {
      if (!representation) throw new Error("files request returned 304 without a cached representation");
      if (generation < appliedGeneration) return snapshot;
      /* A dated 304 is the server confirming this body as of its stamp; an
         undated one (a generation wait) only echoes what the client held. */
      const header = parseFilesBuilt(response.headers.get(FILES_BUILT_HEADER));
      const built = confirmedBuilt(header, representation.built);
      if (header ? filesBuiltBefore(built, shownBuilt) : filesBuiltSuperseded(built, shownBuilt)) {
        const refused = refuseOlder(url, representation.data, representation.etag, representation.raw, built, served);
        scheduleOrCancelCompletionRetry(generationIncomplete, completionTargetGeneration, url, pinnedPath, revision, logicalGeneration ?? generation, completionRetryAttempt, completionRetry);
        return refused;
      }
      const previousSnapshot = snapshot;
      if (snapshot !== representation.data || snapshot.requestScope !== url) {
        snapshot = restoreNotModified(snapshot, representation.data, url);
      }
      /* The answer a restored snapshot carried is still the server's: the
         same rows, now certified, identities kept (#2071). */
      if ((!snapshot.loaded || snapshot.cached) && !(snapshot.cached && generationIncomplete)) {
        snapshot = { ...snapshot, loaded: true, cached: false, scopeCertified: true };
      }
      /* A dated 304 confirms these rows as of a later scan: the generation the
         screen reports moves with the stamp it now holds. */
      if (built && snapshot.builtGeneration !== built.generation) {
        snapshot = { ...snapshot, builtGeneration: built.generation };
      }
      if (snapshot.scanWarning !== scanWarningOf(response)) {
        const { scanWarning: _previous, ...rest } = snapshot;
        const warning = scanWarningOf(response);
        snapshot = warning ? { ...rest, scanWarning: warning } : rest;
      }
      appliedGeneration = generation;
      shownBuilt = built;
      shownServed = served;
      rememberRepresentation(url, snapshot, representation.etag, representation.raw, built, served);
      settleServerPipelines(logicalGeneration ?? generation, !generationIncomplete);
      /* A confirmed body of another scope can name another omitted set: an
         opened older task it fences is asked about again. */
      for (const [id, entry] of hydratedTasks) if (entry.insert && !insertedStands(entry)) void revalidateInserted(id);
      // Generation-completion probes commonly return the same bodyless 304
      // for minutes while a large catalog scan is active. Keep React asleep
      // until the certified representation or a local pipeline overlay changes.
      if (snapshot !== previousSnapshot) publish(url);
      scheduleOrCancelCompletionRetry(generationIncomplete, completionTargetGeneration, url, pinnedPath, revision, logicalGeneration ?? generation, completionRetryAttempt, completionRetry);
      return snapshot;
    }
    /* A browser the server refuses must not keep painting what an earlier
       document was served: the stored snapshot is cleared (`accessDenied`),
       and a restored answer this document never certified leaves the screen. */
    if (response.status === 401 || response.status === 403) {
      authorityGeneration++;
      for (const controller of reservationControllers) controller.abort();
      reserved = 0;
      creations.clear();
      cards = EMPTY_CREATIONS;
      materializedIds = EMPTY_CREATION_IDS;
      for (const controller of creationControllers) controller.abort();
      hooks.accessDenied?.(authority?.owner);
      pipelineOverlays.clear();
      taskOverlays.clear();
      clearHydrated();
      spawnedOverlays.clear();
      serverPipelines = [];
      serverTasks = [];
      serverWorkLinks = EMPTY.workLinks;
      snapshot = { ...EMPTY, requestScope: url, accessDenied: workspaceForbidden(response) };
      shownBuilt = undefined;
      shownServed = undefined;
      representations.clear();
      publish(undefined, "urgent");
    }
    if (!response.ok) throw new Error(`files request failed: ${response.status}`);
    const etag = response.headers.get("ETag");
    let text: string;
    try {
      /* The body phase is cancelled like the headers: the queue moves on at
         once, and the transport is told to stop sending. */
      text = await settledOrAborted(response.text(), read.signal);
    } catch (error) {
      if (read.signal.aborted) release(response);
      if (superseded()) return snapshot;
      throw error;
    }
    if (superseded()) return snapshot;
    const deltaBase = response.headers.get(FILES_DELTA_BASE_HEADER);
    let parsed: FilesResponse | FileEntry[];
    if (deltaBase !== null) {
      parsed = appliedDeltas(representation, deltaBase, etag, text, protocol === "2") as unknown as FilesResponse;
    } else {
      parsed = JSON.parse(text) as FilesResponse | FileEntry[];
    }
    if (!Array.isArray(parsed) && "boardProtocol" in parsed && parsed.boardProtocol !== 2) throw new FilesDeltaMismatch("unsupported board snapshot");
    if (protocol === "2" && (Array.isArray(parsed) || !("boardProtocol" in parsed) || parsed.boardProtocol !== 2)) throw new FilesDeltaMismatch("missing board protocol marker");
    if (completionRetry && !ownsCompletionRetry(url, completionRetry)) return snapshot;
    if (generation < appliedGeneration) return snapshot;
    const built = parseFilesBuilt(response.headers.get(FILES_BUILT_HEADER));
    const parsedData = parsedFilesData(parsed, url);
    // Saved server bytes have the same provisional status as a browser restore.
    // Incomplete follow-ups keep that status until this scope is certified.
    const provisional = serverBootstrap || (snapshot.cached && generationIncomplete);
    const incoming = {
      ...parsedData,
      ...(built ? { builtGeneration: built.generation } : {}),
      ...(scanWarningOf(response) ? { scanWarning: scanWarningOf(response) } : {}),
      ...(provisional ? { loaded: false, cached: true, scopeCertified: false } : {}),
    };
    if (filesBuiltBefore(built, shownBuilt)) {
      const raw = Array.isArray(parsed) ? undefined : rawSharingRows(parsed as unknown as RawFilesResponse, incoming);
      const refused = refuseOlder(url, incoming, etag ?? undefined, etag ? raw : undefined, built, served, healthRequest);
      scheduleOrCancelCompletionRetry(generationIncomplete, completionTargetGeneration, url, pinnedPath, revision, logicalGeneration ?? generation, completionRetryAttempt, completionRetry);
      return refused;
    }
    acceptWriteHealth(incoming.systemHealth?.storage?.writes, healthRequest);
    retireConfirmedSpawnOverlays(incoming);
    /* A restarted server can acknowledge a pinned target generation with its
       global-only stale snapshot before the pin hydration resumes. Keep the
       rows this scope's pin admitted mounted until that generation supplies
       them, so the deep-link owner retains its subscription — on top of the
       answer's own rows, which are the newest: the rest of the scope's last
       representation never comes back (#2072). */
    const keptPinRows = generationIncomplete && pinnedPath
      && representation?.data.files.some((file) => file.path === pinnedPath)
      ? missingPinRows(incoming, representation.data, new Set([...representation.data.pinOverlayPaths, pinnedPath]))
      : [];
    const scopedIncoming = keptPinRows.length
      ? {
          ...incoming,
          files: [...incoming.files, ...keptPinRows],
          pinOverlayPaths: [...incoming.pinOverlayPaths, ...keptPinRows.map((file) => file.path)],
        }
      : incoming;
    /* ID-only rows have no revision in this catalog. A changed body asks the
       server once more about each. A record whose project's omitted set
       stands stays open while it waits; one whose set this body replaced is
       out of the publish below until its answer arrives (`insertedStands`). */
    catalogEpoch++;
    snapshot = patchFilesData(snapshot, scopedIncoming);
    appliedGeneration = generation;
    shownBuilt = built;
    shownServed = served;
    const raw = Array.isArray(parsed) ? undefined
      : scopedIncoming === incoming ? rawSharingRows(parsed as unknown as RawFilesResponse, snapshot) : parsed as unknown as RawFilesResponse;
    if (url === filesApiUrl() && etag && raw && deltaBase === null && text.length <= FILES_SNAPSHOT_MAX_BYTES) {
      fullCatalogText.set(raw, text);
    }
    rememberRepresentation(url, snapshot, etag ?? undefined, etag ? raw : undefined, built, served);
    settleServerPipelines(logicalGeneration ?? generation, !generationIncomplete);
    publish(url);
    for (const [id, entry] of hydratedTasks) if (entry.insert) void revalidateInserted(id);
    scheduleOrCancelCompletionRetry(generationIncomplete, completionTargetGeneration, url, pinnedPath, revision, logicalGeneration ?? generation, completionRetryAttempt, completionRetry);
    return snapshot;
  };

  const scheduleOrCancelCompletionRetry = (
    incomplete: boolean,
    targetGeneration: number | undefined,
    url: string,
    pinnedPath: string | null | undefined,
    revision: number | undefined,
    logicalGeneration: number,
    attempt: number,
    owner?: CompletionRetry,
  ) => {
    if (incomplete && targetGeneration !== undefined) {
      scheduleCompletionRetry(url, pinnedPath, revision, targetGeneration, logicalGeneration, attempt, owner);
    } else {
      cancelCompletionRetry(url);
    }
  };

  const enqueueRevalidate = (
    pinnedPath?: string | null,
    revision?: number,
    requiredGeneration?: number,
    logicalGeneration?: number,
    completionRetryAttempt?: number,
    completionRetry?: CompletionRetry,
    signal?: AbortSignal,
  ): Promise<FilesData> => {
    if (disposed) return Promise.resolve(snapshot);
    const result = requestQueue.then(() => performRevalidate(
      pinnedPath,
      revision,
      requiredGeneration,
      logicalGeneration,
      completionRetryAttempt,
      completionRetry,
      signal,
    ));
    requestQueue = result.then(() => undefined, () => undefined);
    return result;
  };

  const scheduleCompletionRetry = (
    url: string,
    pinnedPath: string | null | undefined,
    revision: number | undefined,
    targetGeneration: number,
    logicalGeneration: number,
    attempt: number,
    owner?: CompletionRetry,
  ) => {
    if (disposed) return;
    if (!hasSubscriber(url)) {
      if (owner) cancelCompletionRetry(url);
      return;
    }
    const pending = completionRetries.get(url);
    if (owner) {
      if (pending !== owner || owner.phase === "canceled") return;
    } else if (pending) {
      if (pending.targetGeneration < targetGeneration) {
        pending.pinnedPath = pinnedPath;
        pending.revision = revision;
        pending.targetGeneration = targetGeneration;
        pending.logicalGeneration = logicalGeneration;
      }
      return;
    }
    const retry: CompletionRetry = owner ?? {
      pinnedPath,
      revision,
      targetGeneration,
      logicalGeneration,
      attempt,
      phase: "scheduled",
    };
    retry.pinnedPath = pinnedPath;
    retry.revision = revision;
    retry.targetGeneration = targetGeneration;
    retry.logicalGeneration = logicalGeneration;
    retry.attempt = attempt;
    retry.phase = "scheduled";
    if (!owner) completionRetries.set(url, retry);
    /* A hidden tab owes this read but does not make it: the chain waits,
       target and pin intact, for resumeCompletionRetries. */
    if (hiddenTrafficSuspended()) {
      retry.phase = "parked";
      return;
    }
    const delay = Math.min(
      FILES_GENERATION_RETRY_MAX_MS,
      FILES_GENERATION_RETRY_MS * 2 ** Math.min(attempt, 10),
    );
    retry.timer = setTimeout(() => {
      retry.timer = undefined;
      if (!ownsCompletionRetry(url, retry)) {
        cancelCompletionRetry(url);
        return;
      }
      if (hiddenTrafficSuspended()) {
        retry.phase = "parked";
        return;
      }
      retry.phase = "queued";
      const nextAttempt = retry.attempt + 1;
      void enqueueRevalidate(
        retry.pinnedPath,
        retry.revision,
        retry.targetGeneration,
        retry.logicalGeneration,
        nextAttempt,
        retry,
      ).catch(() => {
        scheduleCompletionRetry(
          url,
          retry.pinnedPath,
          retry.revision,
          retry.targetGeneration,
          retry.logicalGeneration,
          nextAttempt,
          retry,
        );
      });
    }, delay);
  };

  const pauseCompletionRetries = () => {
    for (const controller of creationControllers) controller.abort();
    for (const retry of completionRetries.values()) {
      if (retry.timer !== undefined) {
        clearTimeout(retry.timer);
        retry.timer = undefined;
        retry.phase = "parked";
      }
      /* In flight: the abort settles through the chain's own catch, which
         reschedules it and parks it there. */
      retry.controller?.abort();
    }
  };

  const resumeCompletionRetries = () => {
    if (disposed) return;
    for (const [url, retry] of [...completionRetries]) {
      if (retry.phase !== "parked") continue;
      scheduleCompletionRetry(
        url,
        retry.pinnedPath,
        retry.revision,
        retry.targetGeneration,
        retry.logicalGeneration,
        retry.attempt,
        retry,
      );
    }
  };

  const revalidate = (pinnedPath?: string | null, revision?: number, signal?: AbortSignal): Promise<FilesData> =>
    enqueueRevalidate(pinnedPath, revision, undefined, undefined, undefined, undefined, signal);

  const applyPipeline = (pipeline: Pipeline, confirmed: boolean) => {
    if (disposed) return;
    /* A deleted/closed draft echo carries hiddenAt — locally it just disappears
       (the server's visibility filter drops it from the next scan too). */
    const hidden = Boolean(pipeline.hiddenAt) && !pipeline.restored;
    pipelineOverlays.set(pipeline.id, {
      pipeline: hidden ? null : pipeline,
      /* An unconfirmed (optimistic) overlay outlives every scan until its PATCH
         echoes or fails; a confirmed one only until a younger scan carries it. */
      minGeneration: confirmed ? requestedGeneration + 1 : Number.POSITIVE_INFINITY,
    });
    composePipelines();
    publish(undefined, "urgent");
  };

  const revertPipeline = (id: string) => {
    if (disposed) return;
    if (!pipelineOverlays.delete(id)) return;
    composePipelines();
    publish(undefined, "urgent");
  };

  /* No later catalog carries an opened older task, so the record itself takes
     the server's row and keeps its links. An echo older than the record, or a
     projected row that lost fields, changes nothing. */
  const updateInserted = (task: BoardTask): boolean => {
    const entry = hydratedTasks.get(task.id);
    if (!entry?.insert || task.omitted || Date.parse(task.updatedAt) < Date.parse(entry.task.updatedAt)) return false;
    const project = canonicalClientProject(task.project, snapshot.projectAliases);
    hydratedTasks.set(task.id, { ...entry, task: project === task.project ? task : { ...task, project } });
    hydratedVersion += 1;
    // The write moved it to a project whose set its answer was not read under.
    if (project !== entry.task.project) void revalidateInserted(task.id);
    return true;
  };
  const acceptTaskEcho = (task: BoardTask) => {
    if (disposed || !updateInserted(task)) return;
    composeTasks();
    publish(undefined, "urgent");
  };

  const applyTask = (task: BoardTask, confirmed = true) => {
    if (disposed) return;
    if (confirmed) updateInserted(task);
    taskOverlays.set(task.id, { task, minGeneration: confirmed ? requestedGeneration + 1 : Number.POSITIVE_INFINITY });
    composeTasks();
    publish(undefined, "urgent");
  };

  const revertTask = (id: string) => {
    if (disposed) return;
    if (!taskOverlays.delete(id)) return;
    composeTasks();
    publish(undefined, "urgent");
  };

  /* Coalesce requests only while both the reader and the record match.
     A late reply must leave a newer revision's read and result intact. */
  const fullRead = <T extends RecordResult>(
    fullReads: Map<string, Promise<T | false>>, record: string, revision: string | undefined,
    url: string, accept: (body: unknown) => T,
  ): Promise<T | false> => {
    const generation = authorityGeneration;
    const key = JSON.stringify([generation, record, revision]);
    const pending = fullReads.get(key);
    if (pending) return pending;
    const read = (async (): Promise<T | false> => {
      try {
        /* Headers and body under the shared deadline: a request the server
           never answers ends as a failed read, which frees this key, so the
           surface's Retry sends a new request. */
        const answer = await boundedRead(async (signal): Promise<{ body: unknown } | null> => {
          const response = await fetcher(url, { cache: "no-store", signal });
          if (!response.ok) { await response.body?.cancel(); return null; }
          return { body: await response.json() as unknown };
        });
        if (!answer || disposed || generation !== authorityGeneration) return false;
        return accept(answer.body);
      } catch {
        return false;
      }
    })().finally(() => fullReads.delete(key));
    fullReads.set(key, read);
    return read;
  };

  const taskUrl = (id: string) => `/api/tasks?id=${encodeURIComponent(id)}`;
  /** Whether a read answer leaves a task row the catalog does not carry shown:
      its project is still one this caller's catalog has. */
  const projectStands = (project: string) => !snapshot.loaded || Boolean(snapshot.boardWindow?.omitted[project]?.tasks)
    || snapshot.projectCatalog.some(row => row.project === project) || serverTasks.some(row => row.project === project);

  type TasksAnswer = { tasks?: BoardTask[]; workLinks?: Record<string, ResolvedWorkLinks> } | null;
  /** One task read under the shared deadline; null is the server's own
      refusal of the record, any other failure throws. */
  const taskAnswer = (id: string): Promise<TasksAnswer> => boundedRead(async (signal) => {
    const response = await fetcher(taskUrl(id), { cache: "no-store", signal });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403 || response.status === 404) return null;
      throw new Error(`task read ${response.status}`);
    }
    return await response.json() as TasksAnswer;
  });
  const omittedRecord = (task: BoardTask, project: string, answer: TasksAnswer): HydratedTask => {
    const workLinks = answer?.workLinks?.[task.id];
    return { task: project === task.project ? task : { ...task, project }, insert: true, mark: omittedMark(project), ...(workLinks ? { workLinks } : {}) };
  };

  /* One check at a time per open older task, however many catalog updates
     arrive meanwhile: an update during a check asks for one more after it. */
  const revalidating = new Map<string, { again: boolean; done: Promise<void> }>();
  const evictInserted = (id: string) => {
    if (!hydratedTasks.delete(id)) return;
    hydratedVersion++;
    composeTasks();
    publish(undefined, "urgent");
  };
  /** Resolves true when the answer settles nothing and one more is owed. */
  const checkInserted = async (id: string): Promise<boolean> => {
    const generation = authorityGeneration;
    const asked = hydratedTasks.get(id);
    if (!asked?.insert) return false;
    const before = omission();
    let answer: TasksAnswer;
    try {
      answer = await taskAnswer(id);
      if (answer && !Array.isArray(answer.tasks)) throw new Error("task read answered no list");
    } catch {
      if (disposed || generation !== authorityGeneration) return false;
      /* A failed check proves nothing about an update elsewhere, so the open
         record stays. Once the set it was read from has changed, only an
         answer can keep it: its surface reads again and offers Retry. */
      const entry = hydratedTasks.get(id);
      if (entry?.insert && entry.mark !== omittedMark(entry.task.project)) evictInserted(id);
      return false;
    }
    if (disposed || generation !== authorityGeneration) return false;
    const entry = hydratedTasks.get(id);
    if (!entry?.insert) return false;
    // A confirmed write replaced the record while this read was out.
    if (entry !== asked) return true;
    const task = answer?.tasks?.find(row => row?.id === id);
    const project = task ? canonicalClientProject(task.project, snapshot.projectAliases) : "";
    // Refused, deleted, moved out of reach or carried by the catalog now: the catalog decides.
    if (!task || task.omitted || typeof revisionOf(task) !== "string" || serverTasks.some(row => row.id === id) || !projectStands(project)) { evictInserted(id); return false; }
    // The set moved again while this answer was out: it confirms nothing.
    if (omittedMark(project, before) !== omittedMark(project)) return true;
    const next = omittedRecord(task, project, answer);
    if (revisionOf(entry.task) === revisionOf(task) && entry.task.project === project
      && JSON.stringify(entry.workLinks ?? null) === JSON.stringify(next.workLinks ?? null)) {
      const fenced = !insertedStands(entry);
      entry.mark = next.mark;
      // The current answer confirms a record the catalog had fenced: it is drawn again.
      if (fenced) { composeTasks(); publish(undefined, "urgent"); }
      return false;
    }
    remember(hydratedTasks, id, next, serverTasks);
    composeTasks();
    publish(undefined, "urgent");
    return false;
  };
  const revalidateInserted = (id: string): Promise<void> => {
    const running = revalidating.get(id);
    if (running) { running.again = true; return running.done; }
    const state: { again: boolean; done: Promise<void> } = { again: false, done: Promise.resolve() };
    revalidating.set(id, state);
    state.done = (async () => {
      try {
        do {
          state.again = false;
          if (await checkInserted(id)) state.again = true;
        } while (state.again && !disposed);
      } finally { revalidating.delete(id); }
    })();
    return state.done;
  };

  /** A row the catalog lacks has no revision to key on: one read serves every
      caller until it settles, across catalog updates. An answer is shown only
      if its project's omitted set still stands as it did when the read left;
      otherwise the server is asked again first, so a task that moved away
      meanwhile is never drawn from the answer that preceded the move. */
  const OMITTED_READS = 3;
  const readOmittedTask = (id: string): Promise<RecordResult> => {
    const generation = authorityGeneration;
    const key = JSON.stringify([generation, `task:${id}`, "id-only"]);
    const pending = taskReads.get(key);
    if (pending) return pending;
    const read = (async (): Promise<RecordResult> => {
      try {
        for (let turn = 0; turn < OMITTED_READS; turn++) {
          const before = omission();
          const answer = await taskAnswer(id);
          if (disposed || generation !== authorityGeneration || taskOverlays.has(id)) return false;
          const tasks = answer?.tasks;
          if (!Array.isArray(tasks)) return false;
          const current = serverTasks.find(row => row.id === id);
          if (!tasks.length && !current) return "missing";
          const task = tasks.find(row => row?.id === id);
          if (!task || task.omitted || typeof revisionOf(task) !== "string") return false;
          // The catalog carries it now, so the ordinary fenced record applies.
          if (current) return acceptCarried(current, task);
          const project = canonicalClientProject(task.project, snapshot.projectAliases);
          if (!projectStands(project)) return "withheld";
          if (omittedMark(project, before) !== omittedMark(project)) continue;
          remember(hydratedTasks, id, omittedRecord(task, project, answer), serverTasks);
          composeTasks();
          publish(undefined, "urgent");
          // An unrelated update landed meanwhile: ask once more, with the record shown.
          if (before.epoch !== catalogEpoch) void revalidateInserted(id);
          return true;
        }
        return false;
      } catch {
        return false;
      }
    })().finally(() => taskReads.delete(key));
    taskReads.set(key, read);
    return read;
  };

  /* A full answer at another revision than the row's is a read that
     succeeded: the task changed between the catalog and this answer, or the
     catalog moved while the answer was out. It is never drawn over the row
     and never reported as a failure. */
  const acceptCarried = (current: BoardTask, task: BoardTask): boolean | "overtaken" => {
    if (revisionOf(task) !== revisionOf(current)) return "overtaken";
    if (current.omitted?.assignments && current.omitted.positions?.length !== current.assignments.length) return false;
    evicted.delete(current);
    const project = canonicalClientProject(task.project, snapshot.projectAliases);
    remember(hydratedTasks, task.id, { task: project === task.project ? task : { ...task, project }, insert: false }, serverTasks);
    composeTasks();
    publish(undefined, "urgent");
    return true;
  };

  const readTaskRecord = (id: string, retry = false): Promise<RecordResult> => {
    const original = serverTasks.find(row => row.id === id);
    if (!original) return readOmittedTask(id);
    if (!retry && evicted.has(original)) return Promise.resolve(false);
    return fullRead<RecordResult>(taskReads, `task:${id}`, revisionOf(original), taskUrl(id), (body) => {
      const task = (body as TasksAnswer)?.tasks?.find?.(row => row?.id === id);
      const current = serverTasks.find(row => row.id === id);
      return task && !task.omitted && typeof revisionOf(task) === "string" && current ? acceptCarried(current, task) : false;
    });
  };

  const readPipelineRecord = (id: string, retry = false): Promise<boolean | "overtaken"> => {
    const source = serverPipelines.find(row => row.id === id);
    if (!source?.boardRevision || (!retry && evicted.has(source))) return Promise.resolve(false);
    const revision = source.boardRevision;
    return fullRead<boolean | "overtaken">(pipelineReads, `pipeline:${id}`, revision, `/api/pipelines/${encodeURIComponent(id)}`, (body) => {
      const answer = body as { pipeline?: Pipeline; revision?: unknown } | null;
      if (!answer?.pipeline || answer.pipeline.id !== id || answer.pipeline.omitted || typeof answer.revision !== "string") return false;
      const current = serverPipelines.find(row => row.id === id);
      if (!current) return false;
      if (current.boardRevision !== answer.revision) return "overtaken";
      evicted.delete(current);
      remember(hydratedPipelines, id, { pipeline: answer.pipeline, revision: answer.revision }, serverPipelines);
      composePipelines();
      publish(undefined, "urgent");
      return true;
    });
  };

  const applySpawnedConversation = (file: FileEntry) => {
    if (disposed) return;
    spawnedOverlays.delete(file.path);
    spawnedOverlays.set(file.path, file);
    while (spawnedOverlays.size > SPAWNED_OVERLAY_CAP) {
      const oldest = spawnedOverlays.keys().next().value as string | undefined;
      if (!oldest) break;
      spawnedOverlays.delete(oldest);
    }
    publish(undefined, "urgent");
  };

  const hydrate = (record: { etag: string; text: string }): boolean => {
    const url = filesApiUrl();
    if (disposed || snapshot.loaded || snapshot.cached || representations.has(url) || !record.etag) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(record.text);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    if ("boardProtocol" in parsed && parsed.boardProtocol !== 2) return false;
    const data: FilesData = { ...parsedFilesData(parsed as FilesResponse, url), loaded: false, cached: true, restored: true, scopeCertified: false };
    snapshot = data;
    serverPipelines = data.pipelines;
    serverTasks = data.tasks;
    serverWorkLinks = data.workLinks;
    const raw = rawSharingRows(parsed as RawFilesResponse, data);
    fullCatalogText.set(raw, record.text);
    rememberRepresentation(url, data, record.etag, raw);
    publish(undefined, "urgent");
    return true;
  };

  const certifiedGlobal = () => {
    const representation = representations.get(filesApiUrl());
    if (!representation?.data.loaded || representation.data.cached || !representation.etag || !representation.raw) return null;
    /* The next document starts from what this one last showed, never older. */
    if (filesBuiltSuperseded(representation.built, shownBuilt)) return null;
    return { etag: representation.etag, raw: representation.raw, ...(representation.served ? { served: representation.served } : {}) };
  };

  const subscribe = (
    listener: (data: FilesData, priority?: "background" | "urgent") => void,
    pinnedPath?: string | null,
  ) => {
    if (disposed) return () => {};
    const requestScope = filesApiUrl(undefined, pinnedPath);
    listeners.set(listener, requestScope);
    void reconcileCreations(true);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) for (const controller of creationControllers) controller.abort();
      if (!hasSubscriber(requestScope)) cancelCompletionRetry(requestScope);
      trimRepresentations();
    };
  };

  const watch = (listener: () => void) => {
    if (disposed) return () => {};
    watchers.add(listener);
    return () => { watchers.delete(listener); };
  };

  const revalidateWriteHealth = async (signal?: AbortSignal): Promise<void> => {
    if (disposed || signal?.aborted) return;
    const request = ++requestedWriteHealth;
    const controller = new AbortController();
    healthControllers.add(controller);
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    // Bound the whole fetch/body read even if the transport ignores AbortSignal.
    let rejectAbort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      rejectAbort = () => reject(new DOMException("storage health aborted", "AbortError"));
      controller.signal.addEventListener("abort", rejectAbort, { once: true });
    });
    const read = async () => {
      const response = await fetcher("/api/files?view=storage-health", { signal: controller.signal, cache: "no-store" });
      if (disposed || controller.signal.aborted) return;
      if (response.status === 401 || response.status === 403) hooks.accessDenied?.();
      if (!response.ok) throw new Error(`storage health request failed: ${response.status}`);
      const writes = await response.json() as StateWriteHealth;
      if ((writes.state !== "ok" && writes.state !== "disk-full")
        || (writes.freeBytes !== null && (typeof writes.freeBytes !== "number" || !Number.isFinite(writes.freeBytes)))
        || (writes.since !== null && typeof writes.since !== "string")) throw new Error("invalid storage write health");
      if (disposed || controller.signal.aborted || request < appliedWriteHealth) return;
      const changed = !equalValue(currentStateWrites, writes);
      acceptWriteHealth(writes, request);
      if (changed) publish(undefined, "urgent");
    };
    try { await Promise.race([read(), cancelled]); }
    finally {
      signal?.removeEventListener("abort", abort);
      controller.signal.removeEventListener("abort", rejectAbort);
      healthControllers.delete(controller);
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    authorityGeneration++;
    for (const controller of reservationControllers) controller.abort();
    for (const controller of creationControllers) controller.abort();
    for (const controller of healthControllers) controller.abort();
    for (const controller of catalogReads) controller.abort();
    for (const requestScope of [...completionRetries.keys()]) cancelCompletionRetry(requestScope);
    listeners.clear();
    watchers.clear();
  };

  return { catalogEpoch: () => catalogEpoch, creationCards: () => cards, materializedCreationIds: () => materializedIds, reserveCreation, restoreCreations, reconcileCreations, dismissCreation, attachCreationLink, refreshCreationAuthority,
    read: () => withStateWrites(withCatalogFailures(withSpawnedOverlays(snapshot))), readScope: exactScopeSnapshot, revalidate, revalidateWriteHealth, subscribe, watch, omittedMarks, applyPipeline, revertPipeline, applyTask, acceptTaskEcho, revertTask, applySpawnedConversation, hydrate, certifiedGlobal, pauseCompletionRetries, resumeCompletionRetries, readBoardWindow, readTaskRecord, readPipelineRecord, dispose };
}

const defaultFilesFetcher: FilesFetcher = (input, init) => fetch(input, init);

/* The cached-first board (#2071, D4). The browser's snapshot store is read the
   moment this module loads, before React mounts; the first request waits for
   that read (bounded), so it can ask conditionally. */
const RESTORE_WAIT_MS = 1_500;
let snapshotStore: FilesSnapshotStore | null = typeof window === "undefined" ? null : indexedDbFilesSnapshotStore();
/* The record is some 10 MB and its first read starts before the reader is
   confirmed. The first confirmed reader takes that read instead of a second
   one. Who may see the record is still decided when it is used. */
const OPENING_READ_MS = 10_000;
let openingRead = startOpeningRead();
function startOpeningRead(): ReturnType<FilesSnapshotStore["read"]> | null {
  if (!snapshotStore) return null;
  const read = snapshotStore.read();
  setTimeout(() => { if (openingRead === read) openingRead = null; }, OPENING_READ_MS);
  return read;
}
let persistedEtag: string | null = null;
let snapshotEpoch = 0;
let snapshotSignature = browserCreationAuthority()?.signature;
let snapshotOwner = browserCreationAuthority()?.owner;
let persistScheduled = false;
let firstPersistDone = false;

function newFilesClientCache(): FilesClientCache {
  return createFilesClientCache(defaultFilesFetcher, {
    authority: browserCreationAuthority,
    unsettled: readerUnsettled,
    /* The catalog is newer than the answers that named the reader: they are
       asked again, and until then nothing saved is drawn for them. */
    served: (stamp) => {
      noteServedReader(stamp);
      const workspaces = readConfirmedWorkspaces();
      if (workspaces && workspacesOvertaken(workspaces, readWorkspacesAsked())) void refreshWorkspaces();
    },
    creationStore: () => snapshotStore,
    accessDenied: (owner) => {
      snapshotEpoch++;
      persistedEtag = null;
      openingRead = null;
      void snapshotStore?.clear(owner);
    },
  });
}

function restoreFilesSnapshot(cache: FilesClientCache, store: FilesSnapshotStore | null): Promise<void> {
  if (!store) return Promise.resolve();
  const before = browserCreationAuthority();
  const epoch = snapshotEpoch;
  const stored = openingRead ?? store.read();
  if (before) openingRead = null;
  const read = stored.then((record) => {
    if (!record || epoch !== snapshotEpoch) return;
    if (record.creations) cache.restoreCreations(record.creations);
    const current = browserCreationAuthority();
    if (!current || before?.signature !== current.signature || record.authority?.owner !== current.owner
      || record.authority.signature !== current.signature || !usableSnapshot(record, Date.now())) return;
    if (cache.hydrate(record)) persistedEtag = record.etag;
  }, () => undefined);
  const bound = new Promise<void>((resolve) => setTimeout(resolve, RESTORE_WAIT_MS));
  return Promise.race([read, bound]);
}

let filesClientCache = newFilesClientCache();
let snapshotRestore: Promise<void> = Promise.resolve();
let restoring = false;
function startSnapshotRestore(): void {
  const pending = restoreFilesSnapshot(filesClientCache, snapshotStore);
  snapshotRestore = pending;
  restoring = true;
  void pending.then(() => { if (snapshotRestore === pending) restoring = false; });
}
startSnapshotRestore();

/* The team and the workspaces name two readers: the older answer is asked for
   again. A server that keeps disagreeing with itself is asked this often. */
const READER_ROUNDS = 3;
let readerRounds = 0;
function settleReader(): void {
  const { view, signInRequired, asked } = readTeamAuthority();
  const workspaces = readConfirmedWorkspaces();
  if (signInRequired || !view || !workspaces || (workspaces.mode === "team" && !workspaces.reader)) return;
  if (sameReader(view, workspaces)) { readerRounds = 0; return; }
  if (readerRounds >= READER_ROUNDS) return;
  readerRounds += 1;
  void (asked > readWorkspacesAsked() ? refreshWorkspaces() : refreshTeamView());
}

const creationAuthorityChanged = () => {
  settleReader();
  if (readerUnsettled()) return;
  const next = browserCreationAuthority();
  const signature = next?.signature;
  const changed = signature !== snapshotSignature;
  /* The same reader with another reach has nothing saved under it, and the
     board stands empty until the fresh catalog answers: that read must not
     wait for storage. A new reader may have a saved board, and a restore the
     change interrupted still owes its receipts. */
  const restore = changed && next !== null && (next.owner !== snapshotOwner || restoring);
  if (changed) {
    snapshotEpoch++;
    snapshotSignature = signature;
    snapshotOwner = next?.owner;
    persistedEtag = null;
    firstPersistDone = false;
  }
  filesClientCache.refreshCreationAuthority();
  if (restore) startSnapshotRestore();
  void filesClientCache.reconcileCreations(true);
};
subscribeTeamAuthority(creationAuthorityChanged);
subscribeConfirmedWorkspaces(creationAuthorityChanged);

export const reservePipelineCreation = () => filesClientCache.reserveCreation();
export const preparePipelineCreation = async () => {
  const cache = filesClientCache;
  const owner = browserCreationAuthority()?.signature;
  await snapshotRestore;
  const current = () => cache === filesClientCache && !!owner && owner === browserCreationAuthority()?.signature;
  if (!current()) return null;
  if (typeof navigator === "undefined" || !navigator.locks) return cache.reserveCreation();
  // The browser owns this lock across documents and releases it on document
  // death. Serialize capacity admission through the existing snapshot record.
  return new Promise<CreationReservation | null>(resolve => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    void navigator.locks.request("delegatus-accepted-create", { signal: controller.signal }, async () => {
      clearTimeout(timer);
      let readTimer: ReturnType<typeof setTimeout>;
      const loaded = await Promise.race([
        Promise.resolve(snapshotStore?.read()).then(record => ({ record })),
        new Promise<null>(resolve => { readTimer = setTimeout(() => resolve(null), 1500); }),
      ]).finally(() => clearTimeout(readTimer));
      if (!loaded) { resolve(null); return; }
      const { record } = loaded;
      if (!current()) { resolve(null); return; }
      if (record?.creations) cache.restoreCreations(record.creations);
      const reservation = cache.reserveCreation();
      if (!reservation) { resolve(null); return; }
      await new Promise<void>(releaseLock => {
        const release = () => {
          reservation.release();
          reservation.signal.removeEventListener("abort", release);
          releaseLock();
        };
        reservation.signal.addEventListener("abort", release, { once: true });
        if (!reservation.current()) { release(); resolve(null); return; }
        resolve({ ...reservation, release });
      });
    }).catch(() => resolve(null)).finally(() => clearTimeout(timer));
  });
};
export const retryPipelineCreationRead = () => filesClientCache.reconcileCreations();
export const dismissPipelineCreation = (id: string) => filesClientCache.dismissCreation(id);
export const attachPipelineCreationLink = (id: string) => filesClientCache.attachCreationLink(id);
const subscribeCreationCards = (listener: () => void) => filesClientCache.subscribe(listener);
const readCreationCards = () => filesClientCache.creationCards();
export function usePipelineCreationCards(): readonly CreationCard[] {
  return useSyncExternalStore(subscribeCreationCards, readCreationCards, () => EMPTY_CREATIONS);
}
const readMaterializedCreationIds = () => filesClientCache.materializedCreationIds();
/** Authorized ID reads can precede the catalog even after a page reload. */
export function useMaterializedCreationIds(): readonly string[] {
  return useSyncExternalStore(subscribeCreationCards, readMaterializedCreationIds, () => EMPTY_CREATION_IDS);
}

/** Write what this document certified, when it differs from what is stored.
    Answers whether the document's first write is settled: the certified
    catalog reached the store, already stands there, or can never be stored
    as it is. `false` is a catalog this reader has not certified yet. */
function persistFilesSnapshot(): boolean {
  const store = snapshotStore;
  if (!store) return true;
  const current = filesClientCache.certifiedGlobal();
  if (!current) return false;
  if (current.etag === persistedEtag || current.raw.secretRequestNotices) return true;
  const authority = browserCreationAuthority();
  if (!authority || !servedTo(current, authority)) return false;
  let text: string;
  try {
    text = catalogText(current.raw);
  } catch {
    return true;
  }
  if (text.length > FILES_SNAPSHOT_MAX_BYTES) return true;
  const epoch = snapshotEpoch;
  persistedEtag = current.etag;
  void store.write({ authority, version: FILES_SNAPSHOT_VERSION, savedAt: Date.now(), etag: current.etag, text },
    () => epoch === snapshotEpoch && authority.signature === browserCreationAuthority()?.signature)
    .catch(() => { if (epoch === snapshotEpoch) persistedEtag = null; });
  return true;
}

/** After the first certified load of a document, on idle time: once. Later
    answers are written when the tab hides (below), not on every revision.
    A load can return before its reader's catalog is certified: a change of
    reader ends the read in flight with what the cache held, and the idle
    turn can come before the replacement answers. That turn settles nothing,
    so the next load asks again; the check it repeats reads no catalog text. */
function persistAfterFirstLoad(): void {
  if (firstPersistDone || persistScheduled || !snapshotStore) return;
  persistScheduled = true;
  const run = () => {
    persistScheduled = false;
    if (persistFilesSnapshot()) firstPersistDone = true;
  };
  if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 5_000 });
  else setTimeout(run, 1_000);
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") persistFilesSnapshot();
  });
}

export function resetFilesClientCacheForTests(store: FilesSnapshotStore | null = null): void {
  filesClientCache.dispose();
  snapshotEpoch++;
  snapshotSignature = browserCreationAuthority()?.signature;
  snapshotOwner = browserCreationAuthority()?.owner;
  snapshotStore = store;
  openingRead = startOpeningRead();
  persistedEtag = null;
  persistScheduled = false;
  firstPersistDone = false;
  filesClientCache = newFilesClientCache();
  startSnapshotRestore();
}

/** Test seam: write the certified answer now instead of on idle or hide. */
export function persistFilesSnapshotForTests(): void {
  persistFilesSnapshot();
}

/**
 * Apply a locally-known pipeline record (an optimistic mutation or a PATCH/POST
 * echo) straight into the client cache and notify every mounted `useFiles` —
 * the board updates in the same frame, with NO /api/files refetch (issue #221:
 * instant stage add/remove). `confirmed: false` marks a not-yet-persisted
 * optimistic state; confirm it with the echo or roll it back with
 * {@link revertPipelineSnapshot}.
 */
export function applyPipelineSnapshot(pipeline: Pipeline, confirmed: boolean): void {
  flushSync(() => filesClientCache.applyPipeline(pipeline, confirmed));
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PIPELINES_PATCHED_EVENT));
}

/**
 * Apply a task row the client learned of outside the scan — the record the
 * server pushed with an attention request (#1836) — so the board draws its
 * card in the same frame. The next complete scan is authoritative and retires
 * the overlay; a row the server no longer carries goes away with it.
 * `confirmed: false` draws an optimistic local write (a dismissed launch, a
 * link, a card being created) that outlives every scan until it is confirmed
 * with the server's row or rolled back with {@link revertTaskSnapshot}.
 */
export function applyTaskSnapshot(task: BoardTask, confirmed = true): void {
  flushSync(() => filesClientCache.applyTask(task, confirmed));
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PIPELINES_PATCHED_EVENT));
}

/** Bring an opened older task up to the row a confirmed write answered: no
    later catalog carries it. Other rows wait for their scan. */
export function acceptTaskEchoSnapshot(task: BoardTask): void {
  filesClientCache.acceptTaskEcho(task);
}

/** Roll back a failed optimistic task write to the server snapshot. */
export function revertTaskSnapshot(id: string): void {
  flushSync(() => filesClientCache.revertTask(id));
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PIPELINES_PATCHED_EVENT));
}

/**
 * One pipeline record as the client cache holds it, overlays included. It only
 * listens: a surface that reads a record this way starts no catalog request of
 * its own, so it follows whatever the mounted `useFiles` keeps current.
 */
export function usePipelineRecord(id: string | null | undefined): Pipeline | null {
  const subscribe = useCallback((notify: () => void) => filesClientCache.subscribe(() => notify()), []);
  const read = useCallback(() => (id ? filesClientCache.read().pipelines.find((pipeline) => pipeline.id === id) ?? null : null), [id]);
  return useSyncExternalStore(subscribe, read, () => null);
}

/** The board summary's window as the client cache holds it
    (docs/design/board-cold-load-summary.md). Stable while it is unchanged. */
export function readBoardTasks() { return filesClientCache.read().tasks; }
export function readBoardAliases() { return filesClientCache.read().projectAliases; }
export function readBoardAuthority() { return snapshotEpoch; }

export function readFilesBoardWindow(): BoardWindow | undefined {
  return filesClientCache.readBoardWindow();
}

/** Subscribe to the cache for {@link readFilesBoardWindow}. */
export function subscribeFilesBoardWindow(notify: () => void): () => void {
  return filesClientCache.watch(notify);
}

/** What a list of older tasks was authorized against: who reads, and which
    older tasks the catalog leaves out (of `projects`, or of every project).
    Equal strings mean the same reader and the same set; see
    {@link FilesClientCache.omittedMarks}. */
export function readOmittedMembership(projects?: readonly string[]): string {
  return `${snapshotEpoch}:${filesClientCache.omittedMarks(projects)}`;
}

/** Read one older finished task the catalog left out, for a surface that
    opens it on request: true once this document carries its full record,
    "missing" when the server no longer answers it, false when the read failed. */
export function openOlderTaskRecord(id: string): Promise<boolean | "missing"> {
  return filesClientCache.readTaskRecord(id, true).then((read) => (read === "withheld" ? "missing" : read === "overtaken" ? false : read));
}

/** Whether an opened surface holds the full record it shows. */
export type FullRecordRead = "ready" | "loading" | "failed" | "missing";

/* Reads whose answer already asked the catalog to move: every surface on one
   record shares the read, and so its one question. */
const catalogAsked = new WeakSet<Promise<RecordResult>>();

/**
 * Keep one row's full record read while `wanted` (docs/design/board-cold-load-summary.md,
 * "Card open"). A summary row that omitted nothing is ready as it is. A row
 * that omitted something is read once per revision it carries, so a newer
 * summary row reads again while the card stays open. The cache keeps the
 * answer whatever happens to this component.
 *
 * A read the server answered at another revision than the row's succeeded:
 * the record changed after the catalog was built. The surface keeps loading,
 * the catalog is asked once per such answer, and the row it brings reads
 * again under its own revision. Only a catalog that has not moved within the
 * read deadline ends as a failed read with Retry.
 */
function useFullRecord<T extends { id: string }>(
  id: string | null | undefined,
  wanted: boolean,
  pick: (data: FilesData, id: string) => T | null,
  partial: (row: T | null) => boolean,
  revision: (row: T | null) => string,
  read: (id: string, retry: boolean) => Promise<RecordResult>,
): { record: T | null; read: FullRecordRead; retry: () => void; absent: boolean } {
  /* A closed card subscribes to nothing: a board of many cards must not scan
     the task list once per card on every update. */
  const subscribe = useCallback((notify: () => void) => (wanted ? filesClientCache.watch(notify) : () => {}), [wanted]);
  const get = useCallback(() => (id && wanted ? pick(filesClientCache.read(), id) : null), [id, wanted, pick]);
  const record = useSyncExternalStore(subscribe, get, () => null);
  const incomplete = partial(record);
  const epoch = useSyncExternalStore(subscribe, () => !record && wanted ? filesClientCache.catalogEpoch() : 0, () => 0);
  const key = id ? `${id}@${revision(record)}:${epoch}` : "";
  const [attempt, setAttempt] = useState(0);
  const [outcome, setOutcome] = useState<{ key: string; ok: RecordResult } | null>(null);
  const explicitRetry = useRef(false);
  const retry = () => { explicitRetry.current = true; setOutcome(null); setAttempt(value => value + 1); };
  const settled = outcome?.key === key ? outcome : null;
  useEffect(() => {
    if (!id || !wanted || !incomplete) return;
    let live = true;
    const manual = explicitRetry.current;
    explicitRetry.current = false;
    const pending = read(id, manual);
    void pending.then((ok) => {
      // A reader the catalog already moved past is reading again under the new row.
      if (!live) return;
      setOutcome({ key, ok });
      if (ok !== "overtaken" || catalogAsked.has(pending)) return;
      catalogAsked.add(pending);
      requestFilesRefresh();
    });
    return () => { live = false; };
  }, [id, wanted, incomplete, key, read, attempt]);
  const waiting = settled?.ok === "overtaken" ? settled : null;
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setOutcome((current) => (current === waiting ? { key: waiting.key, ok: false } : current)), TASK_READ_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [waiting]);
  /* A record that cannot be drawn here reads as missing on every surface.
     `absent` is narrower: the server's own answer that the id is no task. */
  const unavailable = settled?.ok === "missing" || settled?.ok === "withheld";
  const state = !incomplete ? "ready" : unavailable ? "missing" : settled?.ok === false ? "failed" : "loading";
  return { record, read: state, retry, absent: incomplete && settled?.ok === "missing" };
}

const pickTask = (data: FilesData, id: string) => data.tasks.find((task) => task.id === id) ?? null;
const pickPipeline = (data: FilesData, id: string) => data.pipelines.find((pipeline) => pipeline.id === id) ?? null;
const taskPartial = (task: BoardTask | null) => !task || Boolean(task.omitted);
const pipelinePartial = (pipeline: Pipeline | null) => !pipeline || Boolean(pipeline.omitted);
const taskRevision = (task: BoardTask | null) => String((task as { revision?: unknown } | null)?.revision ?? "");
const pipelineRevision = (pipeline: Pipeline | null) => pipeline?.boardRevision ?? "";
const readTask = (id: string, retry: boolean) => filesClientCache.readTaskRecord(id, retry);
const readPipeline = (id: string, retry: boolean) => filesClientCache.readPipelineRecord(id, retry);

/** One task's full record for an opened card, editor or link. While not
    `wanted` it reads and subscribes to nothing and answers no record.
    `absent` is true only once the server answered that the id is no task: a
    refused, unanswered or overtaken read, and a task answered in a project
    this reader's catalog does not show, leave it false. */
export function useTaskRecord(id: string | null | undefined, wanted: boolean): { task: BoardTask | null; read: FullRecordRead; retry: () => void; absent: boolean } {
  const { record, read, retry, absent } = useFullRecord(id, wanted, pickTask, taskPartial, taskRevision, readTask);
  return { task: record, read, retry, absent };
}

/** One lane's full record while the card holding it, its stage popover or its prompt editor is open. */
export function usePipelineFullRecord(id: string | null | undefined, wanted: boolean): { pipeline: Pipeline | null; read: FullRecordRead; retry: () => void } {
  const { record, read, retry } = useFullRecord(id, wanted, pickPipeline, pipelinePartial, pipelineRevision, readPipeline);
  return { pipeline: record, read, retry };
}

/** Roll back a failed optimistic pipeline mutation to the server snapshot. */
export function revertPipelineSnapshot(id: string): void {
  flushSync(() => filesClientCache.revertPipeline(id));
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PIPELINES_PATCHED_EVENT));
}

/**
 * Layer a freshly admitted launch conversation straight into the client cache
 * (issue #919): the spawn receipt already names the durable conversation and
 * launch ids, so every mounted `useFiles` renders the live `spawn:<launchId>`
 * window in the same frame — no `/api/files` round-trip gates the attach. The
 * next confirmed scan replaces the overlay with the server's own projection.
 */
export function applySpawnedConversationSnapshot(file: FileEntry): void {
  flushSync(() => filesClientCache.applySpawnedConversation(file));
}

class FilesDeltaMismatch extends Error {}

/** The server's representation after the deltas in `text`, applied to the
    one this tab certified under `base`. */
function appliedDeltas(
  representation: Representation | undefined,
  base: string,
  etag: string | null,
  text: string,
  board = false,
): RawFilesResponse {
  if (!representation?.raw || representation.etag !== base || !etag) {
    throw new FilesDeltaMismatch("files delta does not apply to the certified representation");
  }
  try {
    const { deltas } = JSON.parse(text) as { deltas: Array<FilesDelta | BoardDelta> };
    if (!Array.isArray(deltas) || !deltas.length || deltas.length > 16) throw new Error("invalid files delta chain");
    if (board && representation.raw.boardProtocol !== 2) throw new Error("board base protocol mismatch");
    let raw = representation.raw;
    let at = base;
    for (const delta of deltas) {
      if (delta.base !== at) throw new Error("files delta chain is broken");
      if (board !== (delta.v === 2)) throw new Error("delta protocol mismatch");
      raw = delta.v === 2 ? applyBoardDelta(raw, delta) : applyFilesDelta(raw, delta);
      at = delta.etag;
    }
    if (at !== etag) throw new Error("files delta chain ends elsewhere");
    return raw;
  } catch (error) {
    throw new FilesDeltaMismatch(error instanceof Error ? error.message : "files delta is unreadable");
  }
}

function responseGeneration(response: Response, name: string): number | undefined {
  const value = response.headers.get(name);
  if (value === null || !/^\d+$/.test(value)) return undefined;
  const generation = Number(value);
  return Number.isSafeInteger(generation) ? generation : undefined;
}

export function filesRequestHeaders(
  etag: string,
  revision?: number,
  generation?: number,
  acceptDelta = false,
): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  if (etag) headers["If-None-Match"] = etag;
  if (etag && acceptDelta) headers[FILES_DELTA_ACCEPT_HEADER] = "1";
  if (revision !== undefined) headers["x-llv-files-revision"] = String(revision);
  if (generation !== undefined) headers["x-llv-files-generation"] = String(generation);
  return Object.keys(headers).length > 0 ? headers : undefined;
}

/**
 * The recurring `/api/files` cadence given the runtime connection: a healthy
 * live stream removes the timer entirely (`live`, freshness rides
 * `files.revision`), every other state keeps the bounded 10s fallback poll.
 */
export function filesPollCadence(connection: "live" | "reconnecting" | "degraded" | "offline"): "poll" | "live" {
  return connection === "live" ? "live" : "poll";
}

function workspaceForbidden(response: Response): boolean {
  return response.status === 403 && response.headers.get(WORKSPACE_ERROR_HEADER) === "workspace_forbidden";
}

export function boardPresenceUrl(project: string): string {
  return "/api/files?project=" + encodeURIComponent(project);
}

/** Polls /api/files. Keeps the last good list on transient fetch errors.
 *
 * A hidden tab asks for nothing (#1994): the recurring poll, revision
 * hydrations and failed-hydration retries wait, and a request in flight when
 * the tab hides is cancelled. What they would have fetched is remembered, and
 * the tab revalidates once — conditionally, usually as a delta — the moment it
 * is visible again. */
export function useFiles(project?: string | null, pinnedPath?: string | null): FilesData {
  const [deniedProject, setDeniedProject] = useState<string | null>(null);
  // Catalog requests remain global. Presence has its own cheap HEAD heartbeat
  // because a quiet live runtime stream performs no recurring catalog GET.
  // Members send it too: its refusal is how an open board learns its project is out of reach.
  // The Overview is no project, so the route refuses it to a member and the answer says nothing.
  const withheld = useOwnerReadsWithheld();
  const presenceProject = project === OVERVIEW && withheld ? null : project;
  useEffect(() => {
    if (!presenceProject) return;
    const controller = new AbortController();
    let latest = 0;
    const heartbeat = () => {
      if (documentHidden()) return;
      const attempt = ++latest;
      void fetch(boardPresenceUrl(presenceProject), { method: "HEAD", cache: "no-store", signal: controller.signal }).then(response => {
        if (controller.signal.aborted || attempt !== latest) return;
        if (response.status === 403 || response.ok) setDeniedProject(workspaceForbidden(response) ? presenceProject : null);
      }).catch(() => {});
    };
    heartbeat();
    const timer = setInterval(heartbeat, 15_000);
    document.addEventListener("visibilitychange", heartbeat);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", heartbeat);
    };
  }, [presenceProject]);
  const [data, setData] = useState<FilesData>(() => filesClientCache.readScope(pinnedPath));
  const requestScope = filesApiUrl(undefined, pinnedPath);
  // A pin changes the subscription scope, while runtime turn settlements
  // remain valid across that change for the same transcript generation.
  const projectStatus = useMemo(() => createRuntimeFilesStatusProjection(), []);
  const committedRef = useRef(data);
  const publisherRef = useRef<BoundedPublisher<FilesData> | null>(null);
  useEffect(() => {
    committedRef.current = data;
    publisherRef.current?.settled();
  }, [data]);
  useEffect(() => {
    let alive = true;
    const cache = filesClientCache;
    const bus = isRuntimeUiEnabled() && typeof window !== "undefined" ? getRuntimeBus() : null;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    let scheduledExpiry = Infinity;
    function scheduleExpiry() {
      const due = projectStatus.nextExpiry();
      if (scheduledExpiry === due) return;
      if (expiryTimer !== undefined) clearTimeout(expiryTimer);
      scheduledExpiry = due;
      if (Number.isFinite(due)) {
        expiryTimer = setTimeout(() => {
          scheduledExpiry = Infinity;
          expiryTimer = undefined;
          if (!alive) return;
          if (projectStatus.expire()) publishBackgroundData(cache.readScope(pinnedPath));
          scheduleExpiry();
        }, Math.min(2_147_483_647, Math.max(0, due - Date.now())));
      }
    }
    function currentStatus(next: FilesData) {
      if (!bus) return next;
      const value = projectStatus(next, bus.getState());
      scheduleExpiry();
      return value;
    }
    /* Scanner generations can change one live row inside a large catalog.
       Keep that reconciliation interruptible so reload, typing and board
       gestures do not wait behind a synchronous whole-Viewer render. A stream
       of live events keeps interrupting a transition, so one that has not
       committed within the deadline is applied urgently instead of waiting for
       React to expire the starved lane. */
    const publisher = createBoundedPublisher<FilesData>({
      apply: (next) => {
        if (alive) setData(next);
      },
      committed: () => committedRef.current,
    });
    publisherRef.current = publisher;
    const publishBackgroundData = (next: FilesData) => {
      if (alive) publisher.publish(currentStatus(next));
    };
    const unsubscribeCache = cache.subscribe((next, priority) => {
      if (priority === "urgent") {
        if (alive) publisher.publish(currentStatus(next), "urgent");
        return;
      }
      publishBackgroundData(next);
    }, pinnedPath);
    // A concurrent mount can yield between reading the cache and subscribing.
    // Reconcile a restore or a reader change that completed in that interval.
    if (!committedRef.current.loaded) {
      const current = cache.readScope(pinnedPath);
      if (current.restored !== committedRef.current.restored ||
          (current.restored && current.files !== committedRef.current.files)) {
        publisher.publish(currentStatus(current), "urgent");
      }
    }
    /* Aborted when the tab hides, so a body still downloading for a board
       nobody is looking at stops costing the phone. */
    let inflight = new AbortController();
    /* Work that came due while hidden and must run when the tab returns. */
    let owedWhileHidden = false;
    const performLoad = async (revision?: number): Promise<boolean> => {
      if (!alive) return true;
      if (hiddenTrafficSuspended()) {
        owedWhileHidden = true;
        return false;
      }
      try {
        /* The first request of a document asks conditionally when a snapshot
           was restored; after that this has long settled. */
        await snapshotRestore;
        if (!alive) return true;
        const signal = memberBoard() ? AbortSignal.any([inflight.signal, AbortSignal.timeout(4_000)]) : inflight.signal;
        await cache.revalidate(pinnedPath, revision, signal);
        persistAfterFirstLoad();
        return true;
      } catch {
        /* keep previous list; a read the hiding tab cancelled is owed */
        if (hiddenTrafficSuspended()) owedWhileHidden = true;
        return false;
      }
    };
    let loadQueue: Promise<void> = Promise.resolve();
    const load = (revision?: number): Promise<boolean> => {
      const result = loadQueue.then(() => performLoad(revision));
      loadQueue = result.then(() => undefined);
      return result;
    };
    let initialRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let hydrateAttempt = 0;
    let hydrateOnVisible = false;
    const hydrateInitial = async () => {
      const hydrated = await load();
      if (!alive) return;
      if (hydrated) {
        hydrateAttempt = 0;
        return;
      }
      /* Hidden: the visibility handler restarts hydration when the tab
         returns instead of retrying into a tab nobody is looking at. */
      if (hiddenTrafficSuspended()) {
        owedWhileHidden = true;
        hydrateOnVisible = true;
        return;
      }
      /* Bounded backoff (issue #696). The old flat 1s retry hammered a dead
         server forever — measured at 32 requests per 30s — while the rail still
         claimed to be loading. The delay now doubles to a 30s ceiling, and the
         failure itself reaches the operator through `catalogFailures`. */
      const delay = Math.min(FILES_HYDRATE_RETRY_MAX_MS, FILES_HYDRATE_RETRY_MS * 2 ** Math.min(hydrateAttempt, 5));
      hydrateAttempt += 1;
      initialRetryTimer = setTimeout(() => {
        initialRetryTimer = null;
        void hydrateInitial();
      }, delay);
    };
    void hydrateInitial();

    /* Live catalog freshness rides files.revision. Write failures cannot emit
       durable events, so live views separately read write-free health every 10s.
       Degraded connections keep the existing full-catalog fallback poll. */
    let timer: ReturnType<typeof setInterval> | null = null;
    let mode: "poll" | "live" | "member" | null = null;
    let lastPollAt = 0;
    let healthController: AbortController | null = null;
    const healthTick = async () => {
      if (!alive || mode !== "live" || documentHidden() || healthController) return;
      // Queue settlement can leave the catalog revision unchanged. Reuse the
      // existing health cadence for bounded ID readback on quiet live boards.
      void cache.reconcileCreations(true);
      if (ownerReadsWithheld()) return;
      const controller = new AbortController();
      healthController = controller;
      const timeout = setTimeout(() => controller.abort(), POLL_MS);
      try { await cache.revalidateWriteHealth(controller.signal); }
      catch { /* Retain known health; the next bounded read retries. */ }
      finally {
        clearTimeout(timeout);
        if (healthController === controller) healthController = null;
      }
    };
    let memberReading = false;
    const pollMember = () => {
      if (!alive || !memberBoard() || memberReading || documentHidden()) return;
      memberReading = true;
      void load().finally(() => { memberReading = false; });
    };
    const pollTick = () => {
      const now = Date.now();
      if (documentHidden() && now - lastPollAt < HIDDEN_POLL_MS) return;
      lastPollAt = now;
      void load();
    };
    const setCadence = (connection = bus?.getState().connection) => {
      const next = memberBoard() ? "member" : connection ? filesPollCadence(connection) : "poll";
      if (next === mode) return;
      mode = next;
      if (timer) clearInterval(timer);
      healthController?.abort();
      timer = next === "member" ? setInterval(pollMember, MEMBER_POLL_MS)
        : setInterval(next === "poll" ? pollTick : () => { void healthTick(); }, POLL_MS);
    };

    /* Flow, workflow and task mutations refresh out of band: strips and
       cards must not sit on stale state for up to a full poll interval. */
    /* Also the operator's explicit "retry" on the degraded catalog state: while
       the first hydration is still backing off, a change event cancels the
       pending wait and starts a fresh attempt now (issue #696). */
    const onChanged = () => {
      if (initialRetryTimer) {
        clearTimeout(initialRetryTimer);
        initialRetryTimer = null;
        hydrateAttempt = 0;
        void hydrateInitial();
        return;
      }
      void load();
    };
    // Confirmation can discard the catalog already in flight; replacement or
    // rescoping also clears certified rows. Each mounted scope owes a fresh
    // read, even when the runtime is live and emits no new files revision.
    let authoritySignature = browserCreationAuthority()?.signature;
    const onAuthorityChanged = () => {
      setCadence();
      const next = browserCreationAuthority()?.signature;
      if (next === authoritySignature) return;
      authoritySignature = next;
      if (next) onChanged();
    };
    const unsubscribeTeamAuthority = subscribeTeamAuthority(onAuthorityChanged);
    const unsubscribeWorkspaces = subscribeConfirmedWorkspaces(onAuthorityChanged);
    window.addEventListener(FLOWS_CHANGED_EVENT, onChanged);
    window.addEventListener(PIPELINES_CHANGED_EVENT, onChanged);
    window.addEventListener(TASKS_CHANGED_EVENT, onChanged);
    window.addEventListener(SESSION_TITLES_CHANGED_EVENT, onChanged);
    window.addEventListener(FILES_CHANGED_EVENT, onChanged);

    let unsubBus = () => {};
    let unsubFiles = () => {};
    let revisionTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingRevision: number | null = null;
    let revisionHydrating = false;
    const scheduleRevisionHydration = (delay: number) => {
      if (revisionTimer) clearTimeout(revisionTimer);
      revisionTimer = setTimeout(() => {
        revisionTimer = null;
        void hydratePendingRevision();
      }, delay);
    };
    const hydratePendingRevision = async () => {
      if (revisionHydrating || pendingRevision === null) return;
      revisionHydrating = true;
      const requestedRevision = pendingRevision;
      const hydrated = await load(requestedRevision);
      revisionHydrating = false;
      if (!alive) return;
      if (hydrated && pendingRevision === requestedRevision) pendingRevision = null;
      /* A hidden tab keeps the revision it owes and hydrates it on return. */
      if (pendingRevision !== null && !hiddenTrafficSuspended()) {
        scheduleRevisionHydration(hydrated ? 0 : FILES_REVISION_RETRY_MS);
      }
    };
    if (bus) {
      const applyConnection = (frame?: RuntimeFrame) => {
        const runtime = bus.getState();
        setCadence(runtime.connection);
        // Session turn events carry status independently of files.revision and
        // its coalesced inventory scan. Every useFiles surface sees this frame.
        if (projectStatus.updateRuntime(runtime, frame)) publishBackgroundData(cache.readScope(pinnedPath));
      };
      applyConnection();
      unsubBus = bus.subscribe(applyConnection);
      scheduleExpiry();
      unsubFiles = bus.subscribeFilesRevision((revision) => {
        if (memberBoard()) return;
        pendingRevision = pendingRevision === null ? revision : Math.max(pendingRevision, revision);
        /* Hidden desktop: a throttle, not a debounce — a busy board must not
           postpone the read forever, and the first revision's read carries
           every later one. */
        if (!documentHidden()) scheduleRevisionHydration(FILES_DEBOUNCE_MS);
        else if (!revisionTimer && !revisionHydrating) scheduleRevisionHydration(HIDDEN_REVISION_COALESCE_MS);
      });
    } else {
      setCadence();
    }

    const onVisibility = () => {
      if (documentHidden()) {
        healthController?.abort();
        /* A desktop keeps its (slower) feed while hidden. */
        if (!hiddenTrafficSuspended()) return;
        inflight.abort();
        inflight = new AbortController();
        cache.pauseCompletionRetries();
        return;
      }
      cache.resumeCompletionRetries();
      void healthTick();
      if (hydrateOnVisible) {
        hydrateOnVisible = false;
        owedWhileHidden = false;
        hydrateAttempt = 0;
        void hydrateInitial();
        return;
      }
      if (pendingRevision !== null) {
        owedWhileHidden = false;
        scheduleRevisionHydration(0);
        return;
      }
      if (owedWhileHidden) {
        owedWhileHidden = false;
        void load();
      } else pollMember();
    };
    window.addEventListener("online", pollMember);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      alive = false;
      if (expiryTimer !== undefined) clearTimeout(expiryTimer);
      publisher.dispose();
      if (publisherRef.current === publisher) publisherRef.current = null;
      window.removeEventListener("online", pollMember);
      document.removeEventListener("visibilitychange", onVisibility);
      inflight.abort();
      healthController?.abort();
      if (timer) clearInterval(timer);
      if (initialRetryTimer) clearTimeout(initialRetryTimer);
      if (revisionTimer) clearTimeout(revisionTimer);
      unsubscribeCache();
      unsubscribeTeamAuthority();
      unsubscribeWorkspaces();
      unsubBus();
      unsubFiles();
      window.removeEventListener(FLOWS_CHANGED_EVENT, onChanged);
      window.removeEventListener(PIPELINES_CHANGED_EVENT, onChanged);
      window.removeEventListener(TASKS_CHANGED_EVENT, onChanged);
      window.removeEventListener(SESSION_TITLES_CHANGED_EVENT, onChanged);
      window.removeEventListener(FILES_CHANGED_EVENT, onChanged);
    };
  }, [pinnedPath, projectStatus]);
  if (project && project !== OVERVIEW && deniedProject === project) return { ...data, accessDenied: true };
  if (data.requestScope === requestScope) return data;
  const scopedFallback = filesClientCache.readScope(pinnedPath);
  const bus = isRuntimeUiEnabled() && typeof window !== "undefined" ? getRuntimeBus() : null;
  return bus ? projectStatus(scopedFallback, bus.getState()) : scopedFallback;
}
