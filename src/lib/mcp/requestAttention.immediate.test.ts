import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { closeAgentRegistryForTests } from "@/lib/agent/registry";
import type { AttentionCallerAuthority } from "@/lib/attention/callerAuthority";
import { answerAttentionRequest, raiseAttentionRequest } from "@/lib/attention/service";
import { readAttentionFile } from "@/lib/attention/store";
import type { AttentionRequestV1 } from "@/lib/attention/types";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import { resetPresenceForTest, upsertPresence } from "@/lib/view/presenceStore";
import type { PresencePayloadV1 } from "@/lib/view/types";

import { requestAttentionOperationKey, viewerMcpBindings } from "./bindings";
import { createMcpToolService, MemoryMcpReceiptStore, type McpReceiptStore, type McpToolResult } from "./server";

/*
 * An agent's request never moves the operator: not to another project, not
 * inside the one they are in, not on a screen with no project open. The call
 * records a notice the operator may press and answers at once, and the answer
 * says that the request was raised and the view stayed where it was.
 */

let sandbox = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  previousStateDir = process.env.LLV_STATE_DIR;
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-mcp-attention-immediate-"));
  process.env.LLV_STATE_DIR = sandbox;
  resetPresenceForTest();
});
afterEach(() => {
  resetPresenceForTest();
  /* The process-wide registry is opened on the first test's state directory;
     each test deletes its own, so the next one must reopen it. */
  closeAgentRegistryForTests();
  if (previousStateDir === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousStateDir;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const REVIEWER = "/tmp/reviewer.jsonl";

const reviewerFile = {
  path: REVIEWER,
  project: "live-log-viewer-next",
  title: "Reviewer — login fix",
  engine: "claude",
  activity: "live",
} as unknown as FileEntry;

const ROOT_CALLER: AttentionCallerAuthority = { kind: "root", conversationId: "conversation_root" };

function bindingsOf(overrides: Record<string, unknown> = {}) {
  return viewerMcpBindings(undefined, undefined, {
    completedFileScan: async () => ({ snapshot: { files: [], projectCatalog: [], complete: true } }),
    listFiles: async () => [reviewerFile],
    loadTasks: () => [] as BoardTask[],
    getPipelines: () => ({ pipelines: [] }),
    getFlowsWithPresets: () => ({ flows: [] }),
    adoptRootSession: () => {},
    attentionAuthority: () => ROOT_CALLER,
    raiseAttentionRequest,
    ...overrides,
  } as never);
}

function service(overrides: Record<string, unknown> = {}) {
  return createMcpToolService(bindingsOf(overrides), new MemoryMcpReceiptStore());
}

const ask = (overrides: Record<string, unknown> = {}) => ({
  clientRequestId: "handoff-1",
  target: { kind: "conversation", path: REVIEWER },
  reason: "The reviewer finished with request-changes.",
  ...overrides,
});

function openView(overrides: Partial<PresencePayloadV1> = {}): PresencePayloadV1 {
  return {
    schemaVersion: 1,
    viewSessionId: "view-1",
    deviceId: "device-desktop",
    device: { kind: "desktop", browser: "chrome" },
    visibility: "visible",
    sequence: 1,
    inputSequence: 1,
    project: "live-log-viewer-next",
    mode: "scheme",
    viewport: { width: 1_600, height: 900, dpr: 2 },
    camera: { x: 10, y: 20, zoom: 0.6, worldRect: { x: 0, y: 0, width: 100, height: 80 } },
    focusedPath: null,
    selectedPaths: [],
    visiblePaths: [],
    board: { renderedRevision: 4, durableRevision: 4, sync: "current" },
    ...overrides,
  };
}

/** Where the operator was, on a record an earlier release already moved. */
const BEFORE = {
  mode: "scheme" as const,
  camera: { x: 120, y: 340, zoom: 0.55 },
  focusedPath: "/tmp/what-i-was-reading.jsonl",
};

type Answer = McpToolResult & {
  attentionId?: string;
  request?: AttentionRequestV1;
  recovered?: boolean;
  delivered?: string;
  viewMoved?: boolean;
  handoff?: unknown;
};

const phoneView = { viewSessionId: "view-phone", deviceId: "device-phone", device: { kind: "mobile", browser: "safari" }, mode: "mobile-focus", viewport: { width: 390, height: 844, dpr: 3 } } as const;

const SCREENS: [string, Partial<PresencePayloadV1>][] = [
  ["the target's own project", {}],
  ["another project", { project: "some-other-project" }],
  ["a screen with no project", { project: null, mode: "overview" }],
  ["a phone", phoneView],
  ["a desktop window narrow enough to draw the phone layout", { viewport: { width: 700, height: 500, dpr: 2 } }],
];

test.each(SCREENS)("with the operator on %s the request is raised and no view is directed", async (_where, view) => {
  upsertPresence(openView(view));

  const result = await service().callTool("request_attention", ask()) as Answer;

  expect(result).toMatchObject({ ok: true, delivered: "notice", viewMoved: false, handoff: null });
  const stored = readAttentionFile().requests;
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({
    state: "pending",
    delivery: "notice",
    offeredTo: [],
    returnPoints: [],
    target: { kind: "conversation", path: REVIEWER },
    operationKey: requestAttentionOperationKey("handoff-1"),
  });
  /* No device and no browser session is named, so no view has a move to make. */
  expect(stored[0]!.directedSessionId).toBeUndefined();
  expect(stored[0]!.acknowledgedBy).toBeUndefined();
  expect(result.attentionId).toBe(stored[0]!.id);
});

test.each(["accepted", "arrived"])("waitFor %s changes nothing: there is no arrival to wait for", async (waitFor) => {
  upsertPresence(openView());
  const result = await service().callTool("request_attention", ask({ waitFor })) as Answer;
  expect(result).toMatchObject({ ok: true, delivered: "notice", viewMoved: false, handoff: null });
});

test("with no view open at all the call fails explicitly and asks nothing durable", async () => {
  const result = await service().callTool("request_attention", ask()) as McpToolResult;

  expect(result.ok).toBe(false);
  expect((result as { details?: { code?: string } }).details?.code).toBe("NO_ACTIVE_VIEW");
  expect(readAttentionFile().requests).toEqual([]);
});

test("a hidden phone is no view: the call is an explicit NO_ACTIVE_VIEW", async () => {
  upsertPresence(openView({ ...phoneView, visibility: "hidden" }));
  const result = await service().callTool("request_attention", ask()) as Answer;
  expect(result.ok).toBe(false);
  expect((result as { details?: { code?: string } }).details?.code).toBe("NO_ACTIVE_VIEW");
  expect(readAttentionFile().requests).toHaveLength(0);
});

test("a replayed clientRequestId returns the committed receipt and records no second notice", async () => {
  upsertPresence(openView());
  const tools = service();
  const first = await tools.callTool("request_attention", ask()) as Answer;
  const again = await tools.callTool("request_attention", ask()) as Answer;

  expect(first.ok).toBe(true);
  expect(again.replayed).toBe(true);
  expect(again.attentionId).toBe(first.attentionId!);
  expect(readAttentionFile().requests).toHaveLength(1);
});

/* ── Finding 1: server-attributed authority gates the request ────────────── */

test("a worker caller is refused with zero durable traces: no record, nothing to show", async () => {
  upsertPresence(openView());
  const result = await service({
    attentionAuthority: () => ({ kind: "worker", conversationId: "conversation_reviewer", role: "reviewer" }),
    authorizedSeats: () => [],
  }).callTool("request_attention", ask()) as Answer;

  expect(result.ok).toBe(false);
  expect((result as { details?: { code?: string; refusedAs?: string } }).details?.code).toBe("ATTENTION_NOT_PERMITTED");
  expect((result as { details?: { refusedAs?: string } }).details?.refusedAs).toBe("worker");
  expect(readAttentionFile().requests).toHaveLength(0);
});

test("an unidentified caller is refused: nothing durable could say who asked", async () => {
  upsertPresence(openView());
  const result = await service({
    attentionAuthority: () => ({ kind: "unidentified" }),
    authorizedSeats: () => [],
  }).callTool("request_attention", ask()) as Answer;

  expect(result.ok).toBe(false);
  expect((result as { details?: { refusedAs?: string } }).details?.refusedAs).toBe("unidentified");
  expect(readAttentionFile().requests).toHaveLength(0);
});

test("the validated orchestrator seat for the target's own project raises the notice", async () => {
  upsertPresence(openView());
  const result = await service({
    attentionAuthority: () => ({ kind: "worker", conversationId: "conversation_manager", role: "orchestrator" }),
    authorizedSeats: () => [{ conversationId: "conversation_manager", path: null, project: "live-log-viewer-next" }],
  }).callTool("request_attention", ask()) as Answer;

  expect(result).toMatchObject({ ok: true, delivered: "notice", viewMoved: false });
  expect(readAttentionFile().requests).toHaveLength(1);
});

test("an orchestrator seated in ANOTHER project is refused cross-project, before anything durable", async () => {
  upsertPresence(openView());
  const result = await service({
    attentionAuthority: () => ({ kind: "worker", conversationId: "conversation_manager", role: "orchestrator" }),
    authorizedSeats: () => [{ conversationId: "conversation_manager", path: null, project: "some-other-project" }],
  }).callTool("request_attention", ask()) as Answer;

  expect(result.ok).toBe(false);
  expect((result as { details?: { refusedAs?: string } }).details?.refusedAs).toBe("cross-project");
  expect(readAttentionFile().requests).toHaveLength(0);
});

/* A revoked or superseded designation never reaches `authorizedSeats` at all —
   `authorizedManagerSeats` fails closed on it (covered by managerAuthority
   tests) — so at this seam it is exactly the plain-worker refusal above. */

/* ── Finding 3: restart replay over the durable operation identity ───────── */

test("a NEW process retrying the same operation adopts the existing record: one record, one notice", async () => {
  upsertPresence(openView());
  /* Two service instances with independent receipt stores — the shape of an
     MCP server that died and restarted. The durable operation identity on
     the record itself is what connects them. */
  const first = await service().callTool("request_attention", ask()) as Answer;
  const retry = await service().callTool("request_attention", ask()) as Answer;

  expect(first.ok).toBe(true);
  expect(retry.ok).toBe(true);
  expect(retry.recovered).toBe(true);
  expect(retry.attentionId).toBe(first.attentionId!);
  expect(readAttentionFile().requests).toHaveLength(1);
});

/** A receipt store holding an unsettled durable claim — what the previous
    process left when it died mid-call — and recording the reconciliation. */
function interruptedReceipts() {
  const completed: McpToolResult[] = [];
  const store: McpReceiptStore = {
    claim: () => ({ kind: "pending", unfinishedAgeMs: 8_000 }),
    complete: (_key, _digest, result) => { completed.push(result); },
  };
  return { store, completed };
}

test("restart BEFORE the record existed: the reconciled retry raises it once", async () => {
  upsertPresence(openView());
  const { store, completed } = interruptedReceipts();
  const result = await createMcpToolService(bindingsOf(), store).callTool("request_attention", ask()) as Answer;

  expect(result.ok).toBe(true);
  expect(readAttentionFile().requests).toHaveLength(1);
  /* The receipt is finally SETTLED, so the operation stops being a permanent
     `call_interrupted` and replays deterministically from here on. */
  expect(completed).toHaveLength(1);
  expect(completed[0]!.ok).toBe(true);
});

/* Records an earlier release directed at a view are still in the store. A retry
   that finds one reports what happened to it and starts nothing. */
test("restart over a record an earlier release directed: the retry answers at once and moves nothing", async () => {
  upsertPresence(openView());
  raiseAttentionRequest({
    origin: "root-agent",
    target: { kind: "conversation", path: REVIEWER },
    frameAtCreation: { project: "live-log-viewer-next", rect: { x: 0, y: 0, w: 0, h: 0 }, boardRevision: null },
    intent: "show",
    reason: "The reviewer finished with request-changes.",
    directedAt: "device-desktop",
    directedAtSession: "view-1",
    operationKey: requestAttentionOperationKey("handoff-1"),
  });
  const { store, completed } = interruptedReceipts();
  const result = await createMcpToolService(bindingsOf(), store).callTool("request_attention", ask()) as Answer;

  expect(result).toMatchObject({ ok: true, recovered: true, delivered: "notice", viewMoved: false, handoff: null });
  expect(readAttentionFile().requests).toHaveLength(1);
  expect(completed[0]!.ok).toBe(true);
});

test("restart over a record an earlier release already landed: the retry says the view had moved", async () => {
  upsertPresence(openView());
  const created = raiseAttentionRequest({
    origin: "root-agent",
    target: { kind: "conversation", path: REVIEWER },
    frameAtCreation: { project: "live-log-viewer-next", rect: { x: 0, y: 0, w: 0, h: 0 }, boardRevision: null },
    intent: "show",
    reason: "The reviewer finished with request-changes.",
    directedAt: "device-desktop",
    directedAtSession: "view-1",
    operationKey: requestAttentionOperationKey("handoff-1"),
  });
  answerAttentionRequest(created.request.id, {
    kind: "arrive",
    deviceId: "device-desktop",
    returnPoint: { deviceId: "device-desktop", capturedAt: new Date().toISOString(), ...BEFORE },
    resolution: "exact",
  });
  const { store, completed } = interruptedReceipts();

  const result = await createMcpToolService(bindingsOf(), store).callTool("request_attention", ask()) as Answer;

  expect(result.ok).toBe(true);
  expect(result.recovered).toBe(true);
  expect(result.attentionId).toBe(created.request.id);
  expect(result.viewMoved).toBe(true);
  expect(readAttentionFile().requests).toHaveLength(1);
  expect(completed[0]!.ok).toBe(true);
});
