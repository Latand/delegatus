import { Database } from "bun:sqlite";
import { dismissAttention } from "@/lib/attention/dismissals";
import * as seatRounds from "@/lib/prototypeReview/seatRounds";
import { TelegramBotStore } from "@/lib/telegram/bot/store";
import * as reportStore from "@/lib/issueReports/store";
import * as settings from "@/lib/operator/settings";
import { roleMemoryCollection } from "@/lib/memory/roleStore";
import { pendingSeatAgenda } from "@/lib/monitor/seatAgenda";
import { authorizedManagerSeats } from "@/lib/orchestrator/authority";
import { productionManagerAuthoritySources } from "@/lib/orchestrator/managerAuthoritySources";
import { updateOperatorSettings } from "@/lib/operator/settings";
import { resolvePrototypeReviewId } from "@/lib/prototypeReview/store";
import { shortId } from "@/lib/shortIds";
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { NextRequest } from "next/server";
import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { AgentRegistry, closeAgentRegistryForTests, setAgentRegistryForTests } from "@/lib/agent/registry";

import { VIEWER_SPAWN_CAPABILITY_ENV } from "@/lib/agent/spawnPolicy";
import type { PublicDenyList } from "@/lib/bridge/publicSafe";
import { ForgeAppWriteRefused, ForgeAppTokenSource, forgeAppWriter } from "@/lib/forge/appWrite";
import manifest from "../../../package.json";
import { ensureLegatusProject } from "@/lib/orchestrator/legatusSeat";
import { readIssueReportPolicy, setIssueReportPolicy } from "@/lib/issueReports/policy";
import { delegatusIssueRepository, issueReportPublisher } from "@/lib/issueReports/publish";
import { fakeAppConnection, CONNECT_SOURCE } from "@/lib/forge/appConnect.fixture";
import { FORGE_APP_ISSUE_PERMISSIONS, mintInstallationToken } from "../../../bin/forge-app-token.mjs";
import { ISSUE_REPORT_QUESTION_ID, issueReportApprovalForm, issueReportApprovalReplies, issueReportFixReplies } from "@/lib/issueReports/approvalForm";
import { issueReportDigest, readIssueReportPreview, recordIssueReportPreview } from "@/lib/issueReports/store";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, readOrchestratorSeatFile } from "@/lib/orchestrator/seats";
import { writeStoredSeatRecord } from "@/lib/orchestrator/seatStoreFixture";
import { readLegatusDecisions } from "@/lib/prototypeReview/legatusDecisions";
import { operatorDecisions } from "@/lib/prototypeReview/read";
import { decidePrototype } from "@/lib/prototypeReview/decision";
import { resetPrototypeDeliveryWorkerForTests, settlePrototypeDeliveriesForTests } from "@/lib/prototypeReview/deliveryWorker";
import { decisionsPOST, publishPOST, reviewReadPOST, reviewScopePOST } from "@/lib/prototypeReview/http";
import { clearSeatRoundsForTests, insertSeatRound, loadSeatRounds, loadEvictedSeatRoundIdentities, SEAT_ROUNDS_LIMIT } from "@/lib/prototypeReview/seatRounds";
import type { DecidePrototypeInput, PrototypeQuestion } from "@/lib/prototypeReview/types";
import { prototypeWorld, type PrototypeWorld } from "@/lib/prototypeReview/world";
import { claimInstall } from "@/lib/team/members";
import { MEMBER_COOKIE } from "@/lib/team/sessions";
import { resetTeamStoreForTests, teamStore } from "@/lib/team/store";
import { createWorkspace, placeProject } from "@/lib/team/workspaces";
import { MEMBER_WORKSPACE_SET } from "@/lib/team/workspacePrincipal";

import { viewerMcpBindings, viewerMcpToolPolicy, type CallerAttribution, type ViewerMcpDomainDependencies } from "./bindings";
import { createMcpToolService, MemoryMcpReceiptStore, SqliteMcpReceiptStore, type McpReceiptStore, MCP_TOOL_NAMES, MUTATING_MCP_TOOL_NAMES, TOOL_INPUT_SCHEMAS, type McpToolResult } from "./server";
import { withWorkspaceMcpFence, workspaceGuardedBindings } from "./workspaceFence";

/*
 * #2518 at the tool boundary: detector hints accompany the agent judgment.
 * What is filed is the stored preview the operator approved, named by its
 * digest, and the approval is the operator's choice in the decision form the
 * seat asked with publish_prototype_review. The form goes through the real
 * publication and decision routes; nothing here files an issue: the publisher
 * is a fake that records what it was handed.
 */

let sandbox = "";
let privacyState = "";
let previousState: string | undefined;
let previousCapability: string | undefined;
let priorOperatorToken: string | undefined;

beforeEach(async () => {
  setSystemTime(new Date("2026-10-26T12:00:00.000Z"));
  privacyState = fs.mkdtempSync(path.join(os.tmpdir(), "llv-mcp-privacy-sources-"));
  priorOperatorToken = process.env.DELEGATUS_OPERATOR_TOKEN;
  process.env.DELEGATUS_OPERATOR_TOKEN = issueReportDigest({ title: "Test proof", body: "Operator session" });
  previousState = process.env.LLV_STATE_DIR;
  previousCapability = process.env[VIEWER_SPAWN_CAPABILITY_ENV];
  process.env.LLV_STATE_DIR = privacyState;
  const registry = new AgentRegistry(path.join(privacyState, "agent-registry.json"), undefined, undefined, { sqliteMode: "sqlite" });
  setAgentRegistryForTests(registry);
  legatusCaller.conversationId = registry.ensureConversation("codex", path.join(privacyState, "report-seat.jsonl"), null).id;
  sandbox = path.join(privacyState, "issue-reports"); fs.mkdirSync(sandbox);
  /* The seat's own capability; the fake Viewer below names the caller itself. */
  process.env[VIEWER_SPAWN_CAPABILITY_ENV] = "a".repeat(43);
  await resetPrototypeDeliveryWorkerForTests();
  clearSeatRoundsForTests();
});
afterEach(async () => {
  await resetPrototypeDeliveryWorkerForTests();
  const { shutdownTaskPageWorker } = await import("@/lib/links/taskPageWorker");
  await shutdownTaskPageWorker();
  closeAgentRegistryForTests();
  resetTeamStoreForTests();
  if (priorOperatorToken === undefined) delete process.env.DELEGATUS_OPERATOR_TOKEN;
  else process.env.DELEGATUS_OPERATOR_TOKEN = priorOperatorToken;
  if (previousState === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previousState;
  if (previousCapability === undefined) delete process.env[VIEWER_SPAWN_CAPABILITY_ENV];
  else process.env[VIEWER_SPAWN_CAPABILITY_ENV] = previousCapability;
  fs.rmSync(sandbox, { recursive: true, force: true });
  fs.rmSync(privacyState, { recursive: true, force: true });
  setSystemTime();
});

const PROJECT = "repo-report";
const SEAT = "conversation_seat";
const SEAT_CALLER: CallerAttribution = { kind: "manager", conversationId: SEAT, role: "orchestrator" };
const OTHER_SEAT = "conversation_other_seat";
const OTHER_SEAT_CALLER: CallerAttribution = { kind: "manager", conversationId: OTHER_SEAT, role: "orchestrator" };
const REPORTER: CallerAttribution = { kind: "agent", conversationId: "conversation_reporter", role: "issue-reporter" };
const DEPUTY: CallerAttribution = { kind: "manager", conversationId: SEAT, role: "orchestrator", via: { deputy: "conversation_deputy" } };
const DENY: PublicDenyList = { accounts: ["claude-main-b"], people: [], local: [], projects: [] };
const REPOSITORY = "example/delegatus";
const ISSUE_URL = `https://${["github", "com"].join(".")}/${REPOSITORY}/issues/4242`;

const JUDGMENT = {
  disposition: "clear" as const,
  assessment: "I reviewed the whole report and judge it suitable for publication.",
  removed: "Removed machine and account details from the evidence.",
  harmlessHints: "The technical error quotation is harmless because it describes tool output.",
  uncertainties: "None after reviewing the whole text.",
};

const REPORT = {
  title: "send_message answers delivered while the recipient never receives it",
  body: [
    "## Symptom", "send_message answered delivered and the recipient's turn never started.",
    "## Observed evidence", "message_receipt answered state delivered; agent_activity showed no new record for ten minutes.",
    "## Impact", "A reviewer stage waited on a message that never arrived.",
    "## Expected behaviour", "The receipt says queued until the recipient reads the message.",
    "## Suggested investigation", "The settlement path in src/lib/mcp/bindings.ts.",
  ].join("\n"),
};

type Publisher = (report: { title: string; body: string }, repository: string) => Promise<string>;
type ApprovalForm = { title: string; questions: PrototypeQuestion[] };

function request(url: string, body: unknown): NextRequest {
  return new NextRequest(`http://localhost${url}`, { method: "POST", headers: { cookie: `llv_operator=${soloBrowserSession()}`, host: "localhost", "sec-fetch-site": "same-origin" }, body: JSON.stringify(body) });
}

/* The operator's answers, as the form's question takes them. */
const YES = { answers: [{ questionId: ISSUE_REPORT_QUESTION_ID, options: [0] }] };
const PUBLISH_AND_FIX = { answers: [{ questionId: ISSUE_REPORT_QUESTION_ID, options: [1] }] };
const FIX_LOCALLY = { answers: [{ questionId: ISSUE_REPORT_QUESTION_ID, options: [2] }] };
const EDIT_FIRST = { answers: [{ questionId: ISSUE_REPORT_QUESTION_ID, options: [3] }] };
const NO = { answers: [{ questionId: ISSUE_REPORT_QUESTION_ID, options: [4] }] };

function harness(options: { legatusProject?: () => string; readDenyList?: () => PublicDenyList; repository?: () => string; publisher?: Publisher; finder?: (report: { title: string; body: string }) => Promise<string | null>; deny?: PublicDenyList; privacyRead?: () => Promise<void>; controlRead?: (url: string) => Promise<Record<string, unknown>>; locale?: "en" | "uk"; projects?: Record<string, string>; memberCookie?: string; workspaceFence?: boolean; liveSeats?: readonly string[] } = {}) {
  updateOperatorSettings({ locale: options.locale ?? "en", source: "chosen" });
  const published: { title: string; body: string; repository: string }[] = [];
  /* Every caller gets its own service and receipt store, as every agent has
     its own MCP server process over the one state directory. */
  const as = (caller: CallerAttribution, receipts: McpReceiptStore = new MemoryMcpReceiptStore()) => {
    const domain = {
      attentionAuthority: () => (caller.conversationId
        ? { kind: "worker", conversationId: caller.conversationId, role: caller.role }
        : { kind: "unidentified" }),
      callerAttribution: () => caller,
      workspaceConversation: () => null,
      workspaceProject: (id: string) => (options.projects?.[id] ?? PROJECT) || null,
      authorizedSeats: () => {
        const sources = productionManagerAuthoritySources();
        return authorizedManagerSeats({ ...sources, conversationFacts: id => id === legatusCaller.conversationId
          ? { hasGeneration: true, superseded: false, project: options.legatusProject?.() ?? null }
          : options.liveSeats?.includes(id) ? { hasGeneration: true, superseded: false, project: null }
            : sources.conversationFacts(id) });
      },
      /* A live seat's replay resolves its stage; these fixtures run no pipelines. */
      ...(options.liveSeats ? { listPipelineRecords: () => [] } : {}),
      publicDenyList: options.privacyRead || options.controlRead ? undefined : options.readDenyList ?? (() => options.deny ?? DENY),
      viewerProjects: () => [PROJECT],
      issueReportsDir: () => sandbox,
      issueReportRepository: options.repository ?? (() => REPOSITORY),
      operatorLocale: () => options.locale ?? "en",
      issueReportFinder: async (report: { title: string; body: string }) => (options.finder ? options.finder(report) : null),
      issueReportPublisher: async (report: { title: string; body: string }, repository: string) => {
        published.push({ ...report, repository });
        return options.publisher ? options.publisher(report, repository) : ISSUE_URL.replace(REPOSITORY, repository);
      },
    };
    /* The Viewer's own prototype routes, with the caller as the project's seat. */
    const world: PrototypeWorld = { ...prototypeWorld, caller: () => ({ conversationId: caller.conversationId, project: options.projects?.[caller.conversationId ?? ""] ?? PROJECT }), stage: () => null, orchestrator: () => caller.conversationId };
    const control = {
      post: async (url: string, body: Record<string, unknown>, headers?: Record<string, string>) => {
        const route = url === "/api/prototype-reviews" ? publishPOST : url === "/api/prototype-reviews/scope" ? reviewScopePOST
          : url === "/api/prototype-reviews/read" ? reviewReadPOST : null;
        if (!route) throw new Error(`unexpected control mutation ${url}`);
        const req = request(url, body);
        if (options.memberCookie) req.cookies.set(MEMBER_COOKIE, options.memberCookie);
        if (url === "/api/prototype-reviews/read") {
          for (const [header, value] of Object.entries(headers ?? {})) req.headers.set(header, value);
        }
        const response = await route(req, world);
        const answer = await response.json() as Record<string, unknown>;
        if (!response.ok) throw new Error(String(answer.error));
        return answer;
      },
      get: async (url: string) => {
        if (options.controlRead) return options.controlRead(url);
        expect(url).toBe("/api/telegram/bot/agent?op=chats&includeInactive=1");
        await options.privacyRead?.();
        return { chats: [] };
      },
    };
    const dependencies = domain as unknown as ViewerMcpDomainDependencies;
    const bindings = viewerMcpBindings(undefined, control, dependencies);
    const service = createMcpToolService(options.workspaceFence ? workspaceGuardedBindings(bindings) : bindings, receipts, viewerMcpToolPolicy(dependencies));
    return options.workspaceFence ? withWorkspaceMcpFence(service, dependencies) : service;
  };
  let next = 0;
  const call = (caller: CallerAttribution, args: Record<string, unknown>) => {
    tick();
    return as(caller).callTool("issue_report", { clientRequestId: `issue-report-${next += 1}`, ...(args.action === "preview" ? { privacyJudgment: JUDGMENT } : {}), ...args }) as Promise<McpToolResult & Record<string, unknown>>;
  };
  /** The seat reads the preview back and asks the operator in the form show
      answers, or in the form given; the answer is the form's review id. */
  const asks = async (digest: string, seat = SEAT_CALLER, form?: ApprovalForm): Promise<string> => {
    const shown = await call(seat, { action: "show", digest });
    expect(shown.ok).toBe(true);
    const asked = await as(seat).callTool("publish_prototype_review", { clientRequestId: `form-${next += 1}`, ...(form ?? shown.approvalForm as ApprovalForm) }) as McpToolResult & Record<string, unknown>;
    expect(asked).toMatchObject({ ok: true, taskId: null });
    return resolvePrototypeReviewId(loadSeatRounds(), asked.reviewId as string)!;
  };
  /** A seat asks with the whole form text and no stored preview, which stays
      possible for a seat outside the report's project. */
  const composes = async (digest: string, seat: CallerAttribution): Promise<string> => {
    const asked = await as(seat).callTool("publish_prototype_review", { clientRequestId: `form-${next += 1}`,
      ...issueReportApprovalForm({ digest, title: REPORT.title }, "en") }) as McpToolResult & Record<string, unknown>;
    expect(asked).toMatchObject({ ok: true, taskId: null });
    return resolvePrototypeReviewId(loadSeatRounds(), asked.reviewId as string)!;
  };
  /** The operator answers the form in Delegatus, through the decision route. */
  const decides = async (reviewId: string, answer: Partial<DecidePrototypeInput> = YES, operatorToken?: string) => {
    reviewId = resolvePrototypeReviewId(loadSeatRounds(), reviewId)!;
    const delivery = { recover: async () => null, send: async () => ({ state: "sent" as const }), retry: async () => ({ state: "sent" as const }) };
    const operator: PrototypeWorld = { ...prototypeWorld, orchestrator: () => loadSeatRounds().find((round) => round.id === reviewId)?.source.conversationId ?? null };
    const project = loadSeatRounds().find(round => round.id === reviewId)!.project;
    const req = request("/api/projects/decisions", { project, reviewId, chosen: [], comment: "", ...answer });
    if (operatorToken) req.headers.set("x-llv-operator-token", operatorToken);
    const response = await decisionsPOST(req, operator, delivery);
    await settlePrototypeDeliveriesForTests();
    expect(response.status).toBe(200);
  };
  /** The seat asks, and the operator chooses the approving option. */
  const approves = async (digest: string, seat = SEAT_CALLER) => decides(await asks(digest, seat));
  const reads = (reviewId: string) => as(legatusCaller).callTool("read_prototype_review", { reviewId });
  return { as, call, published, asks, composes, decides, approves, reads };
}

async function previewed(h: ReturnType<typeof harness>, report = REPORT, reporter = REPORTER): Promise<string> {
  const preview = await h.call(reporter, { action: "preview", ...report });
  expect(preview.ok).toBe(true);
  expect(preview.digest).toBe(shortId(issueReportDigest(report)));
  return issueReportDigest(report);
}

/** A preview written before previews carried a project. Its creator's seat
    lineage, or the project recorded for the creator, proves its owner. */
function unscopedPreview(report = REPORT, createdBy = SEAT): string {
  const preview = recordIssueReportPreview({ ...report, privacyJudgment: JUDGMENT, hints: [], hintWarnings: [] }, createdBy, { directory: sandbox });
  expect(preview.project).toBeUndefined();
  return preview.digest;
}

/** Advance the frozen clock so form ordering never depends on random ids. */
function tick(): void {
  setSystemTime(new Date(Date.now() + 1_000));
}

function designate(project: string, conversationId: string, workspace?: { memberId: string; workspaceId: string }): void {
  const clientRequestId = `seat-${conversationId}`;
  const now = new Date().toISOString();
  expect(beginOrchestratorSeatIntent({ project, conversationId, clientRequestId, mode: "existing", mandate: "Run the project", now, workspace }).kind).toBe("begun");
  expect(completeOrchestratorSeatIntent({ project, conversationId, clientRequestId, path: null, preparedAuthCredentialBaseline: null, now }).kind).toBe("activated");
}

test("the tool is on the published surface, keyed like every other mutation", () => {
  expect(MCP_TOOL_NAMES).toContain("issue_report");
  expect(MUTATING_MCP_TOOL_NAMES.has("issue_report")).toBe(true);
  const schema = TOOL_INPUT_SCHEMAS.issue_report;
  expect(schema.safeParse({ clientRequestId: "a", action: "preview", title: "t", body: "b" }).success).toBe(true);
  expect(schema.safeParse({ clientRequestId: "a", action: "publish", digest: "f".repeat(64) }).success).toBe(true);
  /* Publication takes no approval from its caller: the field is gone. */
  expect(Object.keys(schema.shape)).not.toContain("approval");
  /* The advertised digest accepts the short value shown by preview. */
  expect(schema.safeParse({ clientRequestId: "a", action: "publish", digest: "f".repeat(8) }).success).toBe(true);
  expect(schema.safeParse({ clientRequestId: "a", action: "file" }).success).toBe(false);
});

test.each([
  "The operator's tool returned E_STREAM.",
  "The operator’s tool returned E_STREAM.",
  "The user's tool returned `connection refused during startup`.",
])("ordinary possessive technical evidence remains publishable: %s", async (body) => {
  const h = harness({ deny: { accounts: [], people: [], local: [], projects: [] } });
  for (const encoded of [body, encodeURIComponent(body), [...body].map((char) => `&#${char.codePointAt(0)};`).join("")]) {
    const report = { title: REPORT.title, body: encoded };
    const digest = await previewed(h, report);
    await h.approves(digest);
    expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, published: true });
    expect(h.published.at(-1)).toEqual({ ...report, repository: REPOSITORY });
  }
});

test("technical numeric evidence and source line references remain publishable", async () => {
  const h = harness({ deny: { accounts: [], people: [], local: [], projects: [] } });
  for (const body of [
    "The response carried HTTP status: 503.",
    "The receipt had retryAfterMs: 1000.",
    "Observed attempts: 3; expected attempts: 1.",
    "The settlement path is src/lib/mcp/bindings.ts:1767.",
    "See README.md:12 and ./src/lib/mcp/bindings.ts:1767.",
  ]) {
    const report = { title: REPORT.title, body };
    const digest = await previewed(h, report);
    await h.approves(digest);
    expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, published: true });
    expect(h.published.at(-1)).toEqual({ ...report, repository: REPOSITORY });
  }
});

test("the seat asks in a decision form, and the operator's approving choice files exactly that text, once", async () => {
  const h = harness();
  const digest = await previewed(h);

  const answer = await h.call(SEAT_CALLER, { action: "show", digest });
  expect(answer).toMatchObject({ ok: true, title: REPORT.title, body: REPORT.body, digest: shortId(digest) });
  expect(answer.approvalForm).toEqual({ issueReport: shortId(digest) });
  const form = issueReportApprovalForm({ digest, title: REPORT.title }, "en");
  expect(form).toEqual(issueReportApprovalForm({ digest, title: REPORT.title }, "en"));
  /* Its approving option names the whole digest; the others refuse or ask for an edit. */
  expect(form.questions).toHaveLength(1);
  expect(form.questions[0]).toMatchObject({ id: ISSUE_REPORT_QUESTION_ID, other: true });
  expect(form.questions[0]!.options.map((option) => option.label)).toEqual([issueReportApprovalReplies(digest).en, issueReportFixReplies(digest).en, "Do not publish; fix it locally only", "No, change the text first", "No, do not publish it"]);
  expect(answer).not.toHaveProperty("approvalReplies");
  expect(answer).not.toHaveProperty("approvalReplyDrafts");
  /* A reader who is no seat gets the text and no form to ask. */
  expect((await h.call(REPORTER, { action: "show", digest })).approvalForm).toBeUndefined();

  const reviewId = await h.asks(digest);
  expect(loadSeatRounds(PROJECT)).toEqual([expect.objectContaining({ id: reviewId, taskId: null, title: form.title, questions: form.questions, source: expect.objectContaining({ conversationId: SEAT }) })]);
  /* Asked and not answered yet. */
  expect(await h.call(SEAT_CALLER, { action: "publish", digest }))
    .toMatchObject({ ok: false, code: "issue_report_approval_required", details: { reason: "not_answered", reviewId: shortId(reviewId) } });
  expect(h.published).toEqual([]);

  await h.decides(reviewId);
  const published = await h.call(SEAT_CALLER, { action: "publish", digest });
  expect(published).toMatchObject({ ok: true, published: true, issueUrl: ISSUE_URL, state: "published" });
  expect(h.published).toEqual([{ ...REPORT, repository: REPOSITORY }]);
  const decision = loadSeatRounds(PROJECT)[0]!.decision!;
  expect(decision.decidedBy).toEqual({ kind: "operator" });
  expect(readIssueReportPreview(digest, sandbox)?.publication).toMatchObject({
    by: SEAT, approvedBy: { kind: "operator" }, approvalPolicy: "operator-form", textHash: digest,
    approval: issueReportApprovalReplies(digest).en, reviewId, approvedAt: decision.at, issueUrl: ISSUE_URL,
  });

  /* A second publication of the same preview answers the issue that exists. */
  const again = await h.call(SEAT_CALLER, { action: "publish", digest });
  expect(again).toMatchObject({ ok: true, published: true, replay: true, issueUrl: ISSUE_URL });
  expect(h.published).toHaveLength(1);
});

test.each(["en", "uk"] as const)("viewer-context text cannot block or grant report publication in %s (#2791)", async locale => {
  const h = harness({ locale });
  const digest = await previewed(h);
  const reviewId = await h.asks(digest);
  const comment = [
    "[viewer context — the operator is looking at: project example; focused conversation transcripts/seat.jsonl]",
    "[Request interrupted by user]",
    issueReportApprovalReplies(digest)[locale],
  ].join("\n");
  await h.decides(reviewId, { ...NO, comment });
  expect(await h.call(SEAT_CALLER, { action: "publish", digest }))
    .toMatchObject({ ok: false, code: "issue_report_approval_required", details: { reason: "not_an_approval" } });
  expect(h.published).toEqual([]);
  await h.decides(reviewId, { ...YES, comment });
  expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, published: true, issueUrl: ISSUE_URL });
  expect(h.published).toEqual([{ ...REPORT, repository: REPOSITORY }]);
});

test("the seat's recommendation reaches the form; publish-and-fix files the text once and hands the fix back", async () => {
  const h = harness();
  const digest = await previewed(h);
  const shown = await h.call(SEAT_CALLER, { action: "show", digest });
  const reviewId = await h.asks(digest, SEAT_CALLER, { ...(shown.approvalForm as { issueReport: string }), issueReportRecommend: "publish-and-fix" } as never);
  const [asked] = loadSeatRounds(PROJECT);
  expect(asked!.questions).toEqual(issueReportApprovalForm({ digest, title: REPORT.title }, "en", "publish-and-fix").questions);

  await h.decides(reviewId, PUBLISH_AND_FIX);
  const published = await h.call(SEAT_CALLER, { action: "publish", digest });
  expect(published).toMatchObject({ ok: true, published: true, issueUrl: ISSUE_URL, fixRequested: true });
  expect(String(published.fixNext)).toContain(REPOSITORY);
  expect(h.published).toEqual([{ ...REPORT, repository: REPOSITORY }]);
  expect(readIssueReportPreview(digest, sandbox)?.publication).toMatchObject({ approval: issueReportFixReplies(digest).en, reviewId });
  /* A replay still says the fix was asked for, and files nothing again. */
  expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, replay: true, fixRequested: true });
  expect(h.published).toHaveLength(1);
});

test("fix-locally publishes nothing, and a plain publish carries no fix request", async () => {
  const h = harness();
  const digest = await previewed(h);
  await h.decides(await h.asks(digest), FIX_LOCALLY);
  expect(await h.call(SEAT_CALLER, { action: "publish", digest }))
    .toMatchObject({ ok: false, code: "issue_report_approval_required", details: { reason: "not_an_approval" } });
  expect(h.published).toEqual([]);

  /* A later form answered with the plain publish option files it without a fix. */
  await h.decides(await h.asks(digest));
  const published = await h.call(SEAT_CALLER, { action: "publish", digest });
  expect(published).toMatchObject({ ok: true, published: true });
  expect(published).not.toHaveProperty("fixRequested");
  expect(h.published).toHaveLength(1);
});

test("the form is asked in the operator's language, and its English twin approves as well", async () => {
  const h = harness({ locale: "uk" });
  const digest = await previewed(h);
  const shown = await h.call(SEAT_CALLER, { action: "show", digest });
  expect(shown.approvalForm).toEqual({ issueReport: shortId(digest) });
  expect(issueReportApprovalForm({ digest, title: REPORT.title }, "uk").questions[0]!.options[0]!.label).toBe(issueReportApprovalReplies(digest).uk);

  await h.decides(await h.asks(digest, SEAT_CALLER, issueReportApprovalForm({ digest, title: REPORT.title }, "en")));
  expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, published: true });
  expect(readIssueReportPreview(digest, sandbox)?.publication?.approval).toBe(issueReportApprovalReplies(digest).en);
});

test("a digest that does not match the approved preview is refused and nothing is filed", async () => {
  const h = harness();
  const digest = await previewed(h);
  await h.approves(digest);

  /* The digest of an edited text nobody previewed. */
  const edited = issueReportDigest({ title: REPORT.title, body: `${REPORT.body}\nOne more sentence.` });
  expect(edited).not.toBe(digest);
  expect(await h.call(SEAT_CALLER, { action: "publish", digest: edited }))
    .toMatchObject({ ok: false, code: "issue_report_digest_mismatch" });

  /* A stored preview whose text was changed under its digest. */
  const file = path.join(sandbox, `${digest}.json`);
  const stored = JSON.parse(fs.readFileSync(file, "utf8")) as { body: string };
  fs.writeFileSync(file, JSON.stringify({ ...stored, body: `${stored.body}\nSlipped in after approval.` }));
  expect(await h.call(SEAT_CALLER, { action: "publish", digest }))
    .toMatchObject({ ok: false, code: "issue_report_digest_mismatch" });

  expect(h.published).toEqual([]);
});

test("a form that is not this preview's approval form approves nothing, even answered yes", async () => {
  const h = harness();
  const digest = await previewed(h);
  const exact = issueReportApprovalForm({ digest, title: REPORT.title }, "en");
  const question = exact.questions[0]!;
  const other = issueReportApprovalForm({ digest: "e".repeat(64), title: REPORT.title }, "en");
  for (const form of [
    { ...exact, title: "Publish it?" },
    { ...exact, questions: [{ ...question, text: "Publish?" }] },
    { ...exact, questions: [{ ...question, other: undefined }] },
    { ...exact, questions: [{ ...question, options: [question.options[0]!, { label: "No" }] }] },
    { ...exact, questions: [{ ...question, options: [{ label: question.options[1]!.label, recommended: true }, { label: question.options[0]!.label }, question.options[2]!] }] },
    issueReportApprovalForm({ digest, title: "Another title" }, "en"),
    other,
  ] as ApprovalForm[]) {
    await h.decides(await h.asks(digest, SEAT_CALLER, form));
    expect(await h.call(SEAT_CALLER, { action: "publish", digest }))
      .toMatchObject({ ok: false, code: "issue_report_approval_required", details: { reason: "no_form" } });
  }
  expect(h.published).toEqual([]);
});

test("two previews need two forms: the yes to one never publishes the other", async () => {
  const h = harness();
  const otherReport = { ...REPORT, title: "Delegatus refuses a requested launch" };
  const first = await previewed(h);
  const second = await previewed(h, otherReport);
  await h.approves(first);
  await h.call(SEAT_CALLER, { action: "show", digest: second });
  expect(await h.call(SEAT_CALLER, { action: "publish", digest: second }))
    .toMatchObject({ ok: false, code: "issue_report_approval_required", details: { reason: "no_form" } });
  await h.approves(second);
  for (const digest of [first, second]) expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, published: true });
  expect(h.published).toEqual([{ ...REPORT, repository: REPOSITORY }, { ...otherReport, repository: REPOSITORY }]);
});

test("an agent's decision of the form approves nothing, and the operator's later choice does", async () => {
  const h = harness();
  const digest = await previewed(h);
  const reviewId = await h.asks(digest);
  const world: PrototypeWorld = { ...prototypeWorld, orchestrator: () => null };
  expect(decidePrototype({ kind: "autonomous-seat", project: PROJECT, conversationId: SEAT, authorize: () => {} }, null, { reviewId, chosen: [], comment: "", ...YES }, world)).toBe(true);
  await settlePrototypeDeliveriesForTests();
  expect(loadSeatRounds(PROJECT)[0]!.decision?.decidedBy).toEqual({ kind: "agent", conversationId: SEAT });
  expect(await h.call(SEAT_CALLER, { action: "publish", digest }))
    .toMatchObject({ ok: false, code: "issue_report_approval_required", details: { reason: "not_an_approval", reviewId: shortId(reviewId) } });
  expect(h.published).toEqual([]);

  /* The operator confirms the agent's choice with the same answer: a person decided it now. */
  await h.decides(reviewId);
  expect(loadSeatRounds(PROJECT)[0]!.decision).toMatchObject({ decidedBy: { kind: "operator" }, revision: 2 });
  expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, published: true });
});

test.each([
  ["the edit option", EDIT_FIRST],
  ["the refusing option", NO],
  ["«Other» with a note", { comment: "Publish it after the title changes", answers: [{ questionId: ISSUE_REPORT_QUESTION_ID, options: [], other: true }] }],
  ["the form taken on its recommendations", { skip: true }],
  ["the question set aside", { answers: [{ questionId: ISSUE_REPORT_QUESTION_ID, options: [], skipped: true }] }],
] as const)("%s approves nothing", async (_name, answer) => {
  const h = harness();
  const digest = await previewed(h);
  const reviewId = await h.asks(digest);
  await h.decides(reviewId, answer as Partial<DecidePrototypeInput>);
  expect(await h.call(SEAT_CALLER, { action: "publish", digest }))
    .toMatchObject({ ok: false, code: "issue_report_approval_required", details: { reason: "not_an_approval", reviewId: shortId(reviewId) } });
  expect(h.published).toEqual([]);
});

test("an amended answer counts as it now stands", async () => {
  const h = harness();
  const digest = await previewed(h);
  const reviewId = await h.asks(digest);
  await h.decides(reviewId);
  await h.decides(reviewId, NO);
  expect(await h.call(SEAT_CALLER, { action: "publish", digest }))
    .toMatchObject({ ok: false, code: "issue_report_approval_required", details: { reason: "not_an_approval" } });
  expect(h.published).toEqual([]);
  await h.decides(reviewId);
  expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, published: true });
  expect(h.published).toHaveLength(1);
});

test.each(["en", "uk"] as const)("a refusal explains in %s how to ask and which option approves", async (locale) => {
  const h = harness({ locale });
  const digest = await previewed(h);
  await h.call(SEAT_CALLER, { action: "show", digest });
  const unasked = await h.call(SEAT_CALLER, { action: "publish", digest });
  expect(unasked).toMatchObject({ ok: false, code: "issue_report_approval_required", details: { reason: "no_form" } });
  expect(unasked.error).toContain("publish_prototype_review");
  expect(unasked.error).toContain("issueReport");

  const reviewId = await h.asks(digest);
  const waiting = await h.call(SEAT_CALLER, { action: "publish", digest });
  expect(waiting.error).toContain(shortId(reviewId));
  expect(waiting.error).toContain(locale === "uk" ? "ще не відповів" : "has not answered");

  await h.decides(reviewId, EDIT_FIRST);
  const refused = await h.call(SEAT_CALLER, { action: "publish", digest });
  expect(refused.error).toContain(issueReportApprovalReplies(shortId(digest))[locale]);
  expect(h.published).toEqual([]);
});

/* Review finding 1: an approval was whatever string the seat passed. Each of
   the following reached the forge; none does now. */
test("no form, an unanswered one, and the seat's own account of an approval file nothing", async () => {
  const h = harness();
  const digest = await previewed(h);

  /* Not read back yet. */
  expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: false, code: "issue_report_not_shown" });
  await h.call(SEAT_CALLER, { action: "show", digest });

  /* Nothing asked since. */
  expect(await h.call(SEAT_CALLER, { action: "publish", digest }))
    .toMatchObject({ ok: false, code: "issue_report_approval_required", details: { reason: "no_form" } });

  /* What the seat passes is no evidence, whatever it says. */
  const reviewId = await h.asks(digest);
  for (const approval of ["yes", issueReportApprovalReplies(digest).en, reviewId]) {
    expect(await h.call(SEAT_CALLER, { action: "publish", digest, approval }))
      .toMatchObject({ ok: false, code: "issue_report_approval_required", details: { reason: "not_answered" } });
  }
  expect(h.published).toEqual([]);
});

test("the yes for one preview never publishes another whose digest begins the same way", async () => {
  const h = harness();
  const title = "Delegatus refuses a requested launch";
  const approved = { title, body: "The launch was refused during check 4388." };
  const sibling = { title, body: "The launch was refused during check 181675." };
  const approvedDigest = await previewed(h, approved);
  const siblingDigest = await previewed(h, sibling);
  /* The pair is real: their digests differ and share their first eight characters. */
  expect(approvedDigest).not.toBe(siblingDigest);
  expect(siblingDigest.slice(0, 8)).toBe(approvedDigest.slice(0, 8));
  await h.call(SEAT_CALLER, { action: "show", digest: siblingDigest });
  await h.approves(approvedDigest);

  expect(await h.call(SEAT_CALLER, { action: "publish", digest: siblingDigest }))
    .toMatchObject({ ok: false, code: "issue_report_approval_required", details: { reason: "no_form" } });
  expect(h.published).toEqual([]);

  expect(await h.call(SEAT_CALLER, { action: "publish", digest: approvedDigest })).toMatchObject({ ok: true, published: true });
  expect(h.published).toEqual([{ ...approved, repository: REPOSITORY }]);
});

test("a form counts only when asked after the preview was read back, and only the newest one", async () => {
  const h = harness();
  const digest = await previewed(h);
  /* Asked before the seat could have shown the text. */
  const early = await h.as(SEAT_CALLER).callTool("publish_prototype_review", { clientRequestId: "early-form", ...issueReportApprovalForm({ digest, title: REPORT.title }, "en") }) as McpToolResult & Record<string, unknown>;
  expect(early.ok).toBe(true);
  await h.decides(early.reviewId as string);
  tick();
  await h.call(SEAT_CALLER, { action: "show", digest });
  expect(await h.call(SEAT_CALLER, { action: "publish", digest }))
    .toMatchObject({ ok: false, code: "issue_report_approval_required", details: { reason: "no_form" } });

  /* Approved, then asked again: the newer, unanswered form is the one that counts. */
  await h.approves(digest);
  const newer = await h.asks(digest);
  expect(await h.call(SEAT_CALLER, { action: "publish", digest }))
    .toMatchObject({ ok: false, code: "issue_report_approval_required", details: { reason: "not_answered", reviewId: shortId(newer) } });
  expect(h.published).toEqual([]);

  await h.decides(newer);
  expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, published: true });
  expect(h.published).toHaveLength(1);
});

test("an approval of one preview does not move to another text or another conversation", async () => {
  const h = harness();
  const first = await previewed(h);
  await h.approves(first);
  const secondReport = { title: REPORT.title, body: `${REPORT.body}\nIt happened twice in one hour.` };
  const second = await previewed(h, secondReport);
  expect(second).not.toBe(first);

  /* The seat has not read the edited text back, so it cannot have shown it. */
  expect(await h.call(SEAT_CALLER, { action: "publish", digest: second })).toMatchObject({ ok: false, code: "issue_report_not_shown" });

  /* Read back after the yes to the first text: that yes names another preview. */
  await h.call(SEAT_CALLER, { action: "show", digest: second });
  expect(await h.call(SEAT_CALLER, { action: "publish", digest: second }))
    .toMatchObject({ ok: false, code: "issue_report_approval_required", details: { reason: "no_form" } });

  /* The second text approved in another seat's conversation. */
  await h.approves(second, OTHER_SEAT_CALLER);
  expect(await h.call(SEAT_CALLER, { action: "publish", digest: second }))
    .toMatchObject({ ok: false, code: "issue_report_approval_required", details: { reason: "no_form" } });
  expect(h.published).toEqual([]);

  await h.approves(second);
  expect(await h.call(SEAT_CALLER, { action: "publish", digest: second })).toMatchObject({ ok: true, published: true });
  expect(h.published).toEqual([{ ...secondReport, repository: REPOSITORY }]);
});

test("an approved report survives seat rotation and later shows through the HTTP MCP surface", async () => {
  const h = harness();
  designate(PROJECT, SEAT);
  const digest = await previewed(h);
  const reviewId = await h.asks(digest);
  await h.decides(reviewId);
  const firstShow = readIssueReportPreview(digest, sandbox)!.shown[0]!.at;
  tick();
  designate(PROJECT, OTHER_SEAT);
  expect(readOrchestratorSeatFile().seats[PROJECT]!.predecessorConversationId).toBe(SEAT);

  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const { setMcpHttpDependenciesForTests } = await import("./http");
  const { POST } = await import("@/app/api/mcp/route");
  setMcpHttpDependenciesForTests({ service: async () => h.as(OTHER_SEAT_CALLER), conversationForCapability: () => OTHER_SEAT });
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => POST(new NextRequest(req)) });
  const client = new Client({ name: "report-rotation-fixture", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${listener.port}/api/mcp`), {
      requestInit: { headers: { "x-llv-spawn-capability": "a".repeat(43) } },
    }));
    const call = async (action: string) => (await client.callTool({ name: "issue_report", arguments: { action, digest, clientRequestId: `rotation-${action}` } })).structuredContent;
    expect(await call("show")).toMatchObject({ ok: true, title: REPORT.title, body: REPORT.body });
    tick();
    await h.call(OTHER_SEAT_CALLER, { action: "show", digest });
    const stored = readIssueReportPreview(digest, sandbox)!;
    expect(stored.shown.find(row => row.seat === SEAT)!.at).toBe(firstShow);
    expect(Date.parse(stored.shown.find(row => row.seat === OTHER_SEAT)!.at)).toBeGreaterThan(Date.parse(loadSeatRounds(PROJECT)[0]!.createdAt));
    expect(await call("publish")).toMatchObject({ ok: true, published: true });
    expect(readIssueReportPreview(digest, sandbox)!.publication).toMatchObject({ by: OTHER_SEAT, reviewId });
    expect(loadSeatRounds(PROJECT)).toHaveLength(1);
    expect(h.published).toEqual([{ ...REPORT, repository: REPOSITORY }]);
  } finally {
    await client.close();
    listener.stop(true);
    setMcpHttpDependenciesForTests(null);
  }
});

test.each(["foreign project", "different digest", "changed text", "agent answer"] as const)("rotation refuses %s approval", async (kind) => {
  designate(PROJECT, SEAT);
  const foreign = "conversation_foreign_seat";
  designate("repo-foreign", foreign);
  const h = harness({ projects: { [foreign]: "repo-foreign" } });
  const digest = await previewed(h);
  const form = kind === "different digest" ? issueReportApprovalForm({ digest: "e".repeat(64), title: REPORT.title }, "en") : undefined;
  const reviewId = kind === "foreign project" ? await h.composes(digest, { ...SEAT_CALLER, conversationId: foreign })
    : await h.asks(digest, SEAT_CALLER, form);
  if (kind === "agent answer") {
    expect(decidePrototype({ kind: "autonomous-seat", project: PROJECT, conversationId: SEAT, authorize: () => {} }, null,
      { reviewId, chosen: [], comment: "", ...YES }, { ...prototypeWorld, orchestrator: () => null })).toBe(true);
    await settlePrototypeDeliveriesForTests();
  } else {
    await h.decides(reviewId);
  }
  tick();
  designate(PROJECT, OTHER_SEAT);
  await h.call(OTHER_SEAT_CALLER, { action: "show", digest });
  if (kind === "changed text") {
    const file = path.join(sandbox, `${digest}.json`);
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...stored, body: `${stored.body}\nChanged after approval.` }));
  }
  expect(await h.call(OTHER_SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: false,
    code: kind === "changed text" ? "issue_report_digest_mismatch" : "issue_report_approval_required",
    ...(kind === "changed text" ? {} : { details: { reason: kind === "agent answer" ? "not_an_approval" : "no_form" } }),
  });
  expect(h.published).toEqual([]);
});

test("an approval survives another rotation without a new show or question", async () => {
  designate(PROJECT, SEAT);
  const h = harness();
  const digest = await previewed(h);
  await h.approves(digest);
  tick();
  designate(PROJECT, OTHER_SEAT);
  tick();
  const successor = { ...SEAT_CALLER, conversationId: "conversation_third_seat" };
  designate(PROJECT, successor.conversationId!);
  // Exercise the reader for records written before seatLineage was introduced.
  const legacy = readOrchestratorSeatFile();
  delete legacy.seatLineage;
  writeStoredSeatRecord(legacy);
  expect(await h.call(successor, { action: "publish", digest })).toMatchObject({ ok: true, published: true });
  expect(loadSeatRounds(PROJECT)).toHaveLength(1);
  expect(h.published).toEqual([{ ...REPORT, repository: REPOSITORY }]);
});

test.each(["unreadable", "ambiguous"] as const)("%s seat lineage cannot transfer a predecessor's approval", async (kind) => {
  designate(PROJECT, SEAT);
  const h = harness();
  const digest = await previewed(h);
  await h.approves(digest);
  tick();
  designate(PROJECT, OTHER_SEAT);
  await h.call(OTHER_SEAT_CALLER, { action: "show", digest });
  if (kind === "unreadable") writeStoredSeatRecord("{broken");
  else designate("repo-foreign", OTHER_SEAT);
  expect(await h.call(OTHER_SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: false, details: { reason: "no_form" } });
  expect(h.published).toEqual([]);
});

test("a predecessor's approval form in another project stays with that project", async () => {
  designate(PROJECT, SEAT);
  designate("repo-foreign", SEAT);
  const h = harness({ projects: { [SEAT]: "repo-foreign" } });
  const digest = await previewed(h);
  await h.decides(await h.composes(digest, SEAT_CALLER));
  tick();
  designate(PROJECT, OTHER_SEAT);
  await h.call(OTHER_SEAT_CALLER, { action: "show", digest });
  expect(loadSeatRounds(PROJECT)).toEqual([]);
  expect(await h.call(OTHER_SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: false, details: { reason: "no_form" } });
  expect(h.published).toEqual([]);
});

test("a successor's newer form supersedes a predecessor's approval", async () => {
  designate(PROJECT, SEAT);
  const h = harness();
  const digest = await previewed(h);
  await h.approves(digest);
  tick();
  designate(PROJECT, OTHER_SEAT);
  const newer = await h.asks(digest, OTHER_SEAT_CALLER);
  expect(await h.call(OTHER_SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: false, details: { reason: "not_answered" } });
  await h.decides(newer, NO);
  expect(await h.call(OTHER_SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: false, details: { reason: "not_an_approval" } });
  expect(h.published).toEqual([]);
});

test("a foreign seat's earlier show cannot admit a form asked before the lineage showed it", async () => {
  designate(PROJECT, SEAT);
  const foreign = { ...SEAT_CALLER, conversationId: "conversation_foreign_seat" };
  designate("repo-foreign", foreign.conversationId!);
  const h = harness({ projects: { [foreign.conversationId!]: "repo-foreign" } });
  const digest = await previewed(h);
  await h.call(foreign, { action: "show", digest });
  const early = await h.as(SEAT_CALLER).callTool("publish_prototype_review", { clientRequestId: "early-lineage-form", ...issueReportApprovalForm({ digest, title: REPORT.title }, "en") }) as McpToolResult & Record<string, unknown>;
  expect(early.ok).toBe(true);
  await h.decides(early.reviewId as string);
  tick();
  designate(PROJECT, OTHER_SEAT);
  await h.call(OTHER_SEAT_CALLER, { action: "show", digest });
  expect(await h.call(OTHER_SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: false, details: { reason: "no_form" } });
  expect(h.published).toEqual([]);
});

test("only the seat itself publishes", async () => {
  const h = harness();
  const digest = await previewed(h);
  await h.approves(digest);

  for (const caller of [REPORTER, DEPUTY]) {
    expect(await h.call(caller, { action: "publish", digest }))
      .toMatchObject({ ok: false, code: caller === REPORTER ? "issue_reporter_write_refused" : "issue_report_publish_refused" });
  }
  expect(h.published).toEqual([]);
});

/* Review findings 2 to 5, at the tool boundary: each body below was stored. */
test("concurrent publications of one digest reach the forge once, whoever calls and under whatever request id", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const h = harness({ publisher: async () => { await held; return ISSUE_URL; } });
  const digest = await previewed(h);
  for (const seat of [SEAT_CALLER, OTHER_SEAT_CALLER]) await h.approves(digest, seat);
  const racing = [SEAT_CALLER, OTHER_SEAT_CALLER, SEAT_CALLER, OTHER_SEAT_CALLER].map((seat) => h.call(seat, { action: "publish", digest }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  /* A reading that arrives while the claim is held changes nothing about it. */
  await h.call(SEAT_CALLER, { action: "show", digest });
  expect(readIssueReportPreview(digest, sandbox)?.state).toBe("publishing");
  release();
  const answers = await Promise.all(racing);
  expect(h.published).toHaveLength(1);
  expect(answers.filter((answer) => answer.ok && answer.published === true && answer.replay !== true)).toHaveLength(1);
  for (const answer of answers.filter((row) => !(row.ok && row.published === true))) {
    expect(answer).toMatchObject({ ok: false, code: "issue_report_outcome_unknown" });
  }
  expect(await h.call(OTHER_SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, replay: true, issueUrl: ISSUE_URL });
  expect(h.published).toHaveLength(1);
});

/* Review finding 8: any failure put the preview back and said "retry". */
test("a publication whose outcome is unknown is never repeated, and is settled by finding the issue", async () => {
  let existing: string | null = null;
  const h = harness({
    publisher: async () => { throw new Error("the forge accepted the command and answered no issue URL"); },
    finder: async () => existing,
  });
  const digest = await previewed(h);
  await h.approves(digest);

  const first = await h.call(SEAT_CALLER, { action: "publish", digest });
  expect(first.ok).toBe(false);
  expect(first.code).not.toBe("issue_report_publish_failed");
  expect(readIssueReportPreview(digest, sandbox)?.state).toBe("publishing");

  /* A new request id, a new approval, another seat: none files it again. */
  await h.approves(digest);
  expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: false, code: "issue_report_outcome_unknown", retryable: false });
  await h.approves(digest, OTHER_SEAT_CALLER);
  expect(await h.call(OTHER_SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: false, code: "issue_report_outcome_unknown" });
  expect(h.published).toHaveLength(1);

  /* The issue turns up in the repository: the publication is settled on it. */
  existing = ISSUE_URL;
  expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, published: true, reconciled: true, issueUrl: ISSUE_URL });
  expect(readIssueReportPreview(digest, sandbox)).toMatchObject({ state: "published", publication: { issueUrl: ISSUE_URL } });
  expect(h.published).toHaveLength(1);
});

test("a lost answer is settled at once when the issue is already there", async () => {
  const h = harness({ publisher: async () => { throw Object.assign(new Error("socket hang up"), { stderr: "error connecting" }); }, finder: async () => ISSUE_URL });
  const digest = await previewed(h);
  await h.approves(digest);
  expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, published: true, reconciled: true, issueUrl: ISSUE_URL });
  expect(h.published).toHaveLength(1);
});

test("a refusal that provably came before the write frees the preview for another try", async () => {
  let refuse = true;
  const h = harness({
    publisher: async () => {
      if (refuse) throw new ForgeAppWriteRefused("Delegatus refused this GitHub write: the App is not installed");
      return ISSUE_URL;
    },
  });
  const digest = await previewed(h);
  await h.approves(digest);
  expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: false, code: "issue_report_publish_failed", retryable: true });
  expect(readIssueReportPreview(digest, sandbox)?.state).toBe("preview");

  refuse = false;
  expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, published: true, issueUrl: ISSUE_URL });
  expect(h.published).toHaveLength(2);
});

test("an approved issue report surfaces missing installation permission keys before dispatch", async () => {
  const fake = fakeAppConnection(REPOSITORY);
  fake.set({ installed: true, covered: true });
  fake.items.set(REPOSITORY, JSON.stringify({ ...JSON.parse(fake.items.get(CONNECT_SOURCE)!), installation_id: fake.targetInstallation }));
  let dispatches = 0;
  const tokens = new ForgeAppTokenSource(async repository => {
    try { return await mintInstallationToken(repository, fake.ports, FORGE_APP_ISSUE_PERMISSIONS); }
    catch (error) { throw new ForgeAppWriteRefused((error as Error).message); }
  });
  const h = harness({ publisher: issueReportPublisher({ writer: forgeAppWriter(process.cwd(), 1_000, { tokens, exec: async () => { dispatches++; return ISSUE_URL; } }) }) });
  const digest = await previewed(h); await h.approves(digest);
  const answer = await h.call(SEAT_CALLER, { action: "publish", digest });
  expect(answer).toMatchObject({ ok: false, code: "issue_report_publish_failed", retryable: true });
  expect(answer.error).toContain("missing permissions: issues");
  expect(answer.error).not.toContain("missing, suspended");
  expect(answer.error).not.toContain(fake.pem);
  expect(dispatches).toBe(0); expect(fake.calls.filter(call => call.method === "POST")).toEqual([]);
});

test("a preview needs an identified session and a one-line title", async () => {
  const h = harness();
  expect(await h.call({ kind: "unidentified", conversationId: null, role: null }, { action: "preview", ...REPORT }))
    .toMatchObject({ ok: false, code: "issue_report_caller_unidentified" });
  expect(await h.call(REPORTER, { action: "preview", title: "two\nlines", body: REPORT.body }))
    .toMatchObject({ ok: false, code: "issue_report_invalid", details: { field: "title" } });
  expect(fs.readdirSync(sandbox)).toEqual([]);
});


test("the reporter's hint tool retains findings before a preview exists", async () => {
  const h = harness();
  const body = `The log is under ${["", "home", "someone", "work"].join("/")}.`;
  const answer = await h.call(REPORTER, { action: "hints", title: REPORT.title, body });
  expect(answer.ok).toBe(true);
  const hints = answer.hints as { class: string; where: string; span: { start: number; end: number; text: string } }[];
  const hint = hints.find((hint) => hint.class === "path")!;
  expect(hint.where).toBe("body");
  expect(body.slice(hint.span.start, hint.span.end)).toBe(hint.span.text);
  expect(hint.span.text).toContain("someone");
  const digest = issueReportDigest({ title: REPORT.title, body });
  expect(readIssueReportPreview(digest, sandbox)).toBeNull();
  expect(await h.call(REPORTER, { action: "preview", title: REPORT.title, body })).toMatchObject({ hints });
});

test.each([
  ["host", "It could not reach local" + "host."],
  ["path", `The log is under ${["", "home", "someone", "work"].join("/")}.`],
  ["email", `The contact is ${["mailbox", ["example", "org"].join(".")].join("@")} .`],
  ["id", `The lane ${"3f2b" + "8c1e"} stopped.`],
  ["quote", 'The tool answered "connection refused during startup".'],
  ["person", "Person Bee observed the failure."],
])("a %s hint never blocks preview, storage or approved publication", async (kind, body) => {
  const h = harness({ deny: { ...DENY, people: ["Person Bee"] } });
  for (const where of ["title", "body"] as const) {
    const report = { ...REPORT, [where]: body };
    const answer = await h.call(REPORTER, { action: "preview", ...report });
    expect(answer).toMatchObject({ ok: true, privacyJudgment: JUDGMENT });
    expect(answer.hints).toEqual(expect.arrayContaining([expect.objectContaining({ class: kind, where, span: expect.objectContaining({ text: expect.any(String) }) })]));
    const digest = issueReportDigest(report);
    expect(readIssueReportPreview(digest, sandbox)).toMatchObject({ ...report, privacyJudgment: JUDGMENT, hints: answer.hints });
    const shown = await h.call(SEAT_CALLER, { action: "show", digest });
    expect(shown).toMatchObject({ ...report, privacyJudgment: JUDGMENT, hints: answer.hints });
    expect(shown.previewText).toContain(report.title);
    expect(shown.previewText).toContain(report.body);
    expect(shown.previewText).toContain(JUDGMENT.assessment);
    expect(shown.previewText).toContain("Detector hints");
    expect(shown.previewLanguage).toBe("en");
    expect(shown.approvalForm).toEqual({ issueReport: shortId(digest) });
    expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: false, code: "issue_report_approval_required" });
    await h.approves(digest);
    expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, published: true });
    expect(h.published.at(-1)).toEqual({ ...report, repository: REPOSITORY });
  }
});

test("an approved legacy preview with hints reaches the publisher", async () => {
  designate(PROJECT, SEAT);
  const h = harness();
  const report = { title: REPORT.title, body: "It could not reach local" + "host." };
  const legacy = recordIssueReportPreview(report, SEAT, { directory: sandbox });
  const shown = await h.call(SEAT_CALLER, { action: "show", digest: legacy.digest });
  expect(shown.hints).toEqual(expect.arrayContaining([expect.objectContaining({ class: "host" })]));
  expect(shown.privacyJudgment).toMatchObject({ assessment: expect.stringContaining("legacy preview") });
  await h.approves(legacy.digest);
  expect(await h.call(SEAT_CALLER, { action: "publish", digest: legacy.digest })).toMatchObject({ ok: true, published: true });
  expect(h.published).toEqual([{ ...report, repository: REPOSITORY }]);
});

test("missing hint sources are advisory and cannot block storage or publication", async () => {
  const h = harness({ privacyRead: async () => { throw new Error("private source failure"); } });
  const report = { ...REPORT, body: "It could not reach local" + "host." };
  const answer = await h.call(REPORTER, { action: "preview", ...report });
  expect(answer).toMatchObject({ ok: true, hintWarnings: [expect.stringContaining("unavailable")] });
  expect(answer.hints).toEqual(expect.arrayContaining([expect.objectContaining({ class: "host" })]));
  const digest = issueReportDigest(report);
  const shown = await h.call(SEAT_CALLER, { action: "show", digest });
  expect(shown.hintWarnings).toEqual(answer.hintWarnings);
  await h.approves(digest);
  expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, published: true });
  expect(JSON.stringify(answer)).not.toContain("private source failure");
});

test("preview carries the agent's judgment even with no detector hints", async () => {
  const h = harness();
  const answer = await h.call(REPORTER, { action: "preview", ...REPORT });
  expect(answer).toMatchObject({ ok: true, privacyJudgment: JUDGMENT, hints: [] });
  expect(await h.call(SEAT_CALLER, { action: "show", digest: answer.digest })).toMatchObject({ privacyJudgment: JUDGMENT });
  expect(await h.call(REPORTER, { action: "preview", ...REPORT, privacyJudgment: undefined })).toMatchObject({ ok: false, code: "issue_report_invalid", details: { field: "privacyJudgment" } });
});

test("a draft is prepared without consent and a plain decline ends the report", async () => {
  const h = harness();
  expect(loadSeatRounds(PROJECT)).toEqual([]);
  const prepared = await h.call(REPORTER, { action: "preview", ...REPORT });
  expect(prepared).toMatchObject({ ok: true, title: REPORT.title, body: REPORT.body, privacyJudgment: JUDGMENT });
  expect(loadSeatRounds(PROJECT)).toEqual([]);
  expect(h.published).toEqual([]);

  const digest = issueReportDigest(REPORT);
  const reviewId = await h.asks(digest);
  await h.decides(reviewId, NO);
  // Even a fresh MCP service cannot turn this decline into a publication.
  expect(await h.call(SEAT_CALLER, { action: "publish", digest }))
    .toMatchObject({ ok: false, code: "issue_report_approval_required", details: { reason: "not_an_approval" } });
  expect(h.published).toEqual([]);
  expect(loadSeatRounds(PROJECT)).toHaveLength(1);
  expect(readIssueReportPreview(digest, sandbox)).toMatchObject({ state: "preview", title: REPORT.title, body: REPORT.body });
  expect(fs.readdirSync(sandbox).filter(name => /^[a-f0-9]{64}\.json$/.test(name))).toEqual([`${digest}.json`]);
});

test("public issue language hints stay separate from the localized operator preview", async () => {
  const h = harness({ locale: "uk" });
  const answer = await h.call(REPORTER, { action: "preview", ...REPORT, title: "Виправити публікацію" });
  expect(answer).toMatchObject({ ok: true, previewLanguage: "uk", title: "Виправити публікацію" });
  expect(answer.hintWarnings).toContain("Publication language hint: title line 1 uses another script; write public GitHub prose in English.");
  const shown = await h.call(SEAT_CALLER, { action: "show", digest: answer.digest });
  expect(shown.hintWarnings).toEqual(answer.hintWarnings);
  expect(shown.previewText).not.toContain((answer.hintWarnings as string[])[0]!);
});

const ownRepository = delegatusIssueRepository(manifest.repository.url, "")!;
const legatusCaller: CallerAttribution = { kind: "manager", conversationId: "conversation_report_legatus", role: "legatus" };
const operator = { kind: "operator" as const };

test.each(["policy off", "installation off", "privacy hint", "missing hint source", "foreign repository", "agent claims designation", "skip"] as const)(
  "a report stays on its operator form with %s", async reason => {
    designate(ensureLegatusProject(), legatusCaller.conversationId!);
    if (reason !== "installation off") updateOperatorSettings({ legatus: { enabled: true, changedBy: operator } });
    if (reason !== "policy off") setIssueReportPolicy(true, operator);
    const repository = reason === "foreign repository" ? REPOSITORY : ownRepository;
    const h = harness({ repository: () => repository,
      readDenyList: () => { if (reason === "missing hint source") throw new Error("unavailable"); return DENY; } });
    const report = reason === "privacy hint" ? { ...REPORT, body: "It could not reach local" + "host." } : REPORT;
    const digest = await previewed(h, report);
    const reviewId = await h.asks(digest);
    const caller = reason === "agent claims designation" ? { ...OTHER_SEAT_CALLER, role: "legatus" } : legatusCaller;
    expect(await h.reads(reviewId)).toMatchObject({ ok: true });
    const choice = reason === "skip" ? { skip: true } : YES;
    const refused = await h.as(caller).callTool("legatus_decide", {
      clientRequestId: "report-decision", reviewId, ...choice,
    });
    expect(refused).toMatchObject({ ok: false, code: reason === "agent claims designation" ? "legatus_seat_required" : "legatus_decision_refused" });
    expect(loadSeatRounds(PROJECT)[0]!.decision).toBeUndefined();
    expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: false, code: "issue_report_approval_required" });
    expect(h.published).toEqual([]);
    await h.decides(reviewId);
    expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, published: true });
    expect(h.published).toEqual([{ ...report, repository }]);
  });

test("Legatus needs independent operator proof to publish from a saved human answer", async () => {
  const project = ensureLegatusProject();
  designate(project, legatusCaller.conversationId!);
  const h = harness({ repository: () => ownRepository, projects: { [legatusCaller.conversationId!]: project } });
  const digest = await previewed(h, REPORT, legatusCaller);
  const reviewId = await h.asks(digest, legatusCaller);
  await h.decides(reviewId);
  expect(await h.call(legatusCaller, { action: "publish", digest })).toMatchObject({ ok: false, code: "issue_report_approval_required" });
  expect(h.published).toHaveLength(0);
  await h.decides(reviewId, YES, process.env.DELEGATUS_OPERATOR_TOKEN);
  expect(await h.call(legatusCaller, { action: "publish", digest })).toMatchObject({ ok: true, published: true });
  expect(readIssueReportPreview(digest, sandbox)?.publication?.approvedBy).toEqual(operator);
});

test("a Legatus publisher honors the effective operator choice across projects for the same digest", async () => {
  const project = ensureLegatusProject();
  designate(project, legatusCaller.conversationId!);
  designate(PROJECT, SEAT);
  const h = harness({ repository: () => ownRepository, projects: { [legatusCaller.conversationId!]: project } });
  const digest = await previewed(h, REPORT, legatusCaller);
  const proof = process.env.DELEGATUS_OPERATOR_TOKEN;
  await h.decides(await h.asks(digest, legatusCaller), YES, proof);
  const otherForm = await h.composes(digest, SEAT_CALLER);
  const publish = () => h.call(legatusCaller, { action: "publish", digest });
  await h.decides(otherForm, NO, proof);
  expect(await publish()).toMatchObject({ ok: false, code: "issue_report_approval_required" });
  await h.decides(otherForm, YES);
  expect(await publish()).toMatchObject({ ok: false, code: "issue_report_approval_required" });
  expect(h.published).toEqual([]);
  await h.decides(otherForm, YES, proof);
  expect(await publish()).toMatchObject({ ok: true, published: true });
  expect(h.published).toEqual([{ ...REPORT, repository: ownRepository }]);
});

test("ordinary operator-form approval works without Legatus handover proof", async () => {
  expect(settings.legatusDecisionsEnabled()).toBe(false);
  expect(readIssueReportPolicy()).toBeNull();
  const h = harness({ repository: () => ownRepository });
  const digest = await previewed(h);
  const reviewId = await h.asks(digest);
  await h.decides(reviewId, YES);
  expect(seatRounds.findSeatRound(reviewId)?.decision?.reportOperatorProof).toBeUndefined();
  const permits = seatRounds.issueReportConsent(digest, sandbox);
  expect(permits("operator-form")).toBe(true);
  expect(permits("legatus-decision")).toBe(false);
  expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, published: true });
  expect(h.published).toEqual([{ ...REPORT, repository: ownRepository }]);
  expect(readIssueReportPreview(digest, sandbox)?.publication?.approvalPolicy).toBe("operator-form");
});

test.each(["current ledger", "retained handover"])("replacement approval still needs independent proof after eviction (%s)", async evidence => {
  const project = ensureLegatusProject();
  designate(project, legatusCaller.conversationId!);
  designate(PROJECT, SEAT);
  updateOperatorSettings({ legatus: { enabled: true, changedBy: operator } });
  setIssueReportPolicy(true, operator);
  const people: string[] = [];
  const h = harness({ repository: () => ownRepository, legatusProject: () => project,
    readDenyList: () => ({ ...DENY, people }) });
  const digest = await previewed(h);
  const first = await h.asks(digest);
  expect(await h.reads(first)).toMatchObject({ ok: true });
  expect(await h.as(legatusCaller).callTool("legatus_decide", { clientRequestId: "approve-before-handover", reviewId: first, ...YES }))
    .toMatchObject({ ok: true });
  await settlePrototypeDeliveriesForTests();
  expect(seatRounds.findSeatRound(first)?.decision).toMatchObject({ issueReportApproval: { digest } });
  people.push("recipient");
  const publish = () => h.call(SEAT_CALLER, { action: "publish", digest });
  expect(await publish()).toMatchObject({ ok: false, code: "issue_report_approval_required" });
  const handedBack = seatRounds.findSeatRound(first)!;
  expect(handedBack.priorDelegatedReport).toBeDefined();
  expect(handedBack.decision).toBeUndefined();
  if (evidence === "retained handover") {
    const db = new Database(path.join(privacyState, "state.sqlite"));
    try { db.query("DELETE FROM state_rows WHERE collection='issue-report-consent' AND row_key=?").run(digest); }
    finally { db.close(); }
  }
  const replacement = await h.asks(digest);
  expect(seatRounds.findSeatRound(first)?.supersededBy).toBe(replacement);
  expect(seatRounds.findSeatRound(replacement)?.priorDelegatedReport).toBeUndefined();
  await h.decides(replacement);
  expect(await publish()).toMatchObject({ ok: false, code: "issue_report_approval_required" });
  for (let i = 0; i < SEAT_ROUNDS_LIMIT - 1; i++) {
    tick();
    const id = "pr_" + i.toString(16).padStart(32, "0");
    insertSeatRound({ ...handedBack, id, publicationKey: id, questions: [], title: "Ordinary form",
      priorDelegatedReport: undefined, createdAt: new Date().toISOString() });
  }
  expect(seatRounds.findSeatRound(first)).toBeUndefined();
  expect(loadEvictedSeatRoundIdentities(PROJECT)).toContainEqual(expect.objectContaining({ id: first }));
  expect(await publish()).toMatchObject({ ok: false, code: "issue_report_approval_required" });
  expect(readIssueReportPreview(digest, sandbox)?.state).toBe("preview");
  expect(h.published).toEqual([]);
  await h.decides(replacement, YES, process.env.DELEGATUS_OPERATOR_TOKEN);
  expect(await publish()).toMatchObject({ ok: true, published: true });
  expect(h.published).toEqual([{ ...REPORT, repository: ownRepository }]);
}, 30_000);

test("report form reads and receipt replay require the original source", async () => {
  const project = ensureLegatusProject();
  const foreign = "repo-report-foreign";
  designate(project, legatusCaller.conversationId!);
  designate(PROJECT, SEAT);
  designate(foreign, OTHER_SEAT);
  const h = harness({ legatusProject: () => project, projects: { [OTHER_SEAT]: foreign } });
  const legacy = recordIssueReportPreview(REPORT, SEAT, { directory: sandbox });
  expect(legacy.project).toBeUndefined();
  const legacyId = await h.asks(legacy.digest);
  const foreignReport = { title: "Synthetic draft from the other project", body: "A distinct retained draft." };
  const foreignDigest = await previewed(h, foreignReport, OTHER_SEAT_CALLER);
  const foreignId = await h.asks(foreignDigest, OTHER_SEAT_CALLER);
  const copyId = `pr_${"c".repeat(32)}`;
  reportStore.markIssueReportShown(foreignDigest, SEAT, { directory: sandbox });
  insertSeatRound({ ...seatRounds.findSeatRound(foreignId)!, id: copyId, publicationKey: copyId, project: PROJECT,
    source: { conversationId: SEAT } });

  const receiptFile = path.join(privacyState, "form-read-receipts.sqlite");
  const read = async (caller: CallerAttribution, args: Record<string, unknown>) => {
    const receipts = new SqliteMcpReceiptStore(receiptFile);
    try { return await h.as(caller, receipts).callTool("read_prototype_review", args); }
    finally { receipts.close(); }
  };
  const readList = (key?: string) => read(SEAT_CALLER, key ? { clientRequestId: key } : {});
  const readOne = (reviewId: string, key?: string) => read(legatusCaller, { reviewId,
    ...(key ? { clientRequestId: key } : {}) });
  const listed = await readList("list-report-forms");
  expect(listed).toMatchObject({ ok: true, rounds: [{ id: shortId(legacyId) }] });
  expect(JSON.stringify(listed)).toContain(REPORT.title);
  expect(JSON.stringify(listed)).not.toContain(foreignReport.title);
  expect(await readOne(legacyId, "read-report-form")).toMatchObject({ ok: true, issueReportPreview: { ...REPORT, digest: legacy.digest } });
  const refused = await readOne(copyId);
  expect(refused).toMatchObject({ ok: false, code: "workspace_forbidden" });
  expect(JSON.stringify(refused)).not.toContain(foreignReport.title);
  const foreignSource = path.join(sandbox, `${foreignDigest}.json`);
  fs.renameSync(foreignSource, `${foreignSource}.removed`);
  expect(await readOne(copyId)).toMatchObject({ ok: false, code: "workspace_forbidden" });

  const source = path.join(sandbox, `${legacy.digest}.json`);
  fs.renameSync(source, `${source}.removed`);
  expect(reportStore.issueReportWasShown(legacy.digest, SEAT, sandbox)).toBe(true);
  expect(await readList()).toMatchObject({ ok: true, rounds: [], waitingReviewId: null });
  const replay = await readList("list-report-forms");
  expect(replay).toMatchObject({ ok: true, replayed: true, rounds: [], waitingReviewId: null });
  expect(JSON.stringify(replay)).not.toContain(REPORT.title);
  expect(JSON.stringify(replay)).not.toContain(foreignReport.title);
  const missing = await readOne(legacyId, "read-report-form");
  expect(missing).toMatchObject({ ok: false, code: "workspace_forbidden" });
  expect(JSON.stringify(missing)).not.toContain(REPORT.title);
}, 30_000);

test("a preview stays closed to a caller whose project cannot be told", async () => {
  const h = harness();
  const digest = await previewed(h);
  const unknown: CallerAttribution = { kind: "unidentified", conversationId: null, role: null };
  const refused = await h.call(unknown, { action: "show", digest });
  expect(refused).toMatchObject({ ok: false, code: "issue_report_project_forbidden" });
  expect(JSON.stringify(refused)).not.toContain(REPORT.title);
  expect(await h.call(REPORTER, { action: "show", digest })).toMatchObject({ ok: true, title: REPORT.title });
});

test("the same words previewed in another project neither read nor change the first project's review", async () => {
  const foreign = "repo-report-foreign";
  const people: string[] = [];
  const h = harness({ projects: { [OTHER_SEAT]: foreign }, readDenyList: () => ({ ...DENY, people }) });
  const digest = await previewed(h);
  const mine = () => readIssueReportPreview(digest, sandbox);
  const before = mine();
  const files = () => fs.readdirSync(sandbox).sort();
  const stored = files();
  // The other project's own deny list and judgment would both add to the review.
  people.push("recipient");
  const hints = await h.call(OTHER_SEAT_CALLER, { action: "hints", ...REPORT });
  expect(hints).toMatchObject({ ok: true, hints: expect.arrayContaining([expect.objectContaining({ class: "person" })]) });
  const refused = await h.call(OTHER_SEAT_CALLER, { action: "preview", ...REPORT,
    privacyJudgment: { ...JUDGMENT, removed: "Another project's notes.", disposition: "operator-review" } });
  expect(refused).toMatchObject({ ok: false, code: "issue_report_project_forbidden" });
  expect(JSON.stringify(refused)).not.toContain(JUDGMENT.removed);
  expect(mine()).toEqual(before);
  expect(files()).toEqual(stored);
  people.length = 0;
  expect(await h.call(REPORTER, { action: "preview", ...REPORT })).toMatchObject({ ok: true, hints: [], privacyJudgment: JUDGMENT });
  expect(await h.call(REPORTER, { action: "show", digest })).toMatchObject({ ok: true, privacyJudgment: JUDGMENT });
  // The refused project can still prepare its own words.
  expect(await h.call(OTHER_SEAT_CALLER, { action: "preview", ...REPORT, title: `${REPORT.title} again` })).toMatchObject({ ok: true });
});

test("a competing project can win the digest while the privacy scan is running", async () => {
  const rival = "repo-other-project";
  const h = harness({ readDenyList: () => {
    recordIssueReportPreview({ ...REPORT, privacyJudgment: JUDGMENT, hints: [], hintWarnings: [] },
      OTHER_SEAT, { directory: sandbox, project: rival });
    return { ...DENY, people: ["recipient"] };
  } });
  const result = await h.call(REPORTER, { action: "preview", ...REPORT,
    privacyJudgment: { ...JUDGMENT, disposition: "operator-review" } });
  expect(result).toMatchObject({ ok: false, code: "issue_report_project_forbidden" });
  expect(JSON.stringify(result)).not.toContain(JUDGMENT.removed);
  expect(readIssueReportPreview(issueReportDigest(REPORT), sandbox)).toMatchObject({
    project: rival, hints: [], hintWarnings: [], privacyJudgment: JUDGMENT,
  });
});

test("losing the caller project during a privacy scan cannot create a preview or mark a legacy report shown", async () => {
  const projects = { [SEAT]: PROJECT };
  const h = harness({ projects, readDenyList: () => { projects[SEAT] = ""; return DENY; } });
  const legacy = recordIssueReportPreview(REPORT, REPORTER.conversationId, { directory: sandbox });
  const reply = await h.call(SEAT_CALLER, { action: "show", digest: legacy.digest });
  expect(reply).toMatchObject({ ok: false, code: "issue_report_project_forbidden" });
  expect(JSON.stringify(reply)).not.toContain(REPORT.body);
  expect(readIssueReportPreview(legacy.digest, sandbox)?.shown).toEqual([]);
  projects[SEAT] = PROJECT;
  const draft = { ...REPORT, title: "A draft while the project changes" };
  expect(await h.call(SEAT_CALLER, { action: "preview", ...draft })).toMatchObject({ ok: false, code: "issue_report_project_forbidden" });
  expect(readIssueReportPreview(issueReportDigest(draft), sandbox)).toBeNull();
});

test("a saved MCP receipt cannot disclose a legacy review after its source becomes unprovable", async () => {
  const creator = REPORTER.conversationId!;
  const projects = { [creator]: PROJECT };
  const h = harness({ projects });
  const digest = unscopedPreview(REPORT, creator);
  const receipts = new MemoryMcpReceiptStore();
  const read = () => h.as(SEAT_CALLER, receipts).callTool("issue_report", {
    clientRequestId: "read-retained-report", action: "show", digest: shortId(digest),
  });
  expect(await read()).toMatchObject({ ok: true, title: REPORT.title });
  expect(await read()).toMatchObject({ ok: true, replayed: true });
  projects[creator] = "";
  const denied = await read();
  expect(denied).toMatchObject({ ok: false, code: "issue_report_project_forbidden" });
  expect(JSON.stringify(denied)).not.toContain(JUDGMENT.removed);
});

test("a preview kept from before projects opens only to its author's proved project", async () => {
  const foreign = "repo-report-foreign";
  const reporter = REPORTER.conversationId!;
  const h = harness({ projects: { [OTHER_SEAT]: foreign, [reporter]: PROJECT } });
  const legacy = unscopedPreview(REPORT, reporter);
  const unknown: CallerAttribution = { kind: "agent", conversationId: "conversation_adrift", role: "issue-reporter" };
  const adrift = harness({ projects: { [unknown.conversationId!]: "" } });
  const orphan = unscopedPreview({ ...REPORT, title: "A report whose author is unknown" }, unknown.conversationId!);
  for (const [answer, title] of [
    [await adrift.call(unknown, { action: "show", digest: legacy }), REPORT.title],
    [await h.call(OTHER_SEAT_CALLER, { action: "show", digest: legacy }), REPORT.title],
    [await h.call(OTHER_SEAT_CALLER, { action: "preview", ...REPORT }), REPORT.title],
    [await adrift.call(SEAT_CALLER, { action: "show", digest: orphan }), "A report whose author is unknown"],
  ] as const) {
    expect(answer).toMatchObject({ ok: false, code: "issue_report_project_forbidden" });
    expect(JSON.stringify(answer)).not.toContain(title);
    expect(JSON.stringify(answer)).not.toContain(JUDGMENT.removed);
  }
  expect(readIssueReportPreview(legacy, sandbox)?.shown).toEqual([]);
  expect(await h.call(SEAT_CALLER, { action: "show", digest: legacy })).toMatchObject({ ok: true, title: REPORT.title });
  expect(await h.call(REPORTER, { action: "preview", ...REPORT })).toMatchObject({ ok: true, privacyJudgment: JUDGMENT });
  // No caller without a project adds another such record.
  const draft = { ...REPORT, title: "A new draft from nowhere" };
  expect(await adrift.call(unknown, { action: "preview", ...draft })).toMatchObject({ ok: false, code: "issue_report_project_forbidden" });
  expect(readIssueReportPreview(issueReportDigest(draft), sandbox)).toBeNull();
});

test("Legatus form read refuses an unproved source before returning its stored title", async () => {
  const project = ensureLegatusProject();
  designate(project, legatusCaller.conversationId!);
  const h = harness({ repository: () => ownRepository, projects: { [legatusCaller.conversationId!]: project } });
  const digest = await previewed(h, REPORT, legatusCaller);
  const reviewId = await h.asks(digest, legatusCaller);
  for (const file of fs.readdirSync(sandbox).filter(name => name.startsWith(`${digest}.shown.`))) {
    fs.rmSync(path.join(sandbox, file));
  }
  const result = await h.reads(reviewId);
  expect(result).toMatchObject({ ok: false, code: "workspace_forbidden" });
  expect(JSON.stringify(result)).not.toContain(REPORT.title);
});

test("a fresh read after re-designating the same Legatus conversation cannot revive its prior approval", async () => {
  const project = ensureLegatusProject();
  designate(project, legatusCaller.conversationId!);
  updateOperatorSettings({ legatus: { enabled: true, changedBy: operator } });
  setIssueReportPolicy(true, operator);
  const h = harness({ repository: () => ownRepository, projects: { [legatusCaller.conversationId!]: project } });
  const digest = await previewed(h, REPORT, legatusCaller);
  const reviewId = await h.asks(digest, legatusCaller);
  expect(await h.reads(reviewId)).toMatchObject({ ok: true });
  expect(await h.as(legatusCaller).callTool("legatus_decide", { clientRequestId: "first-designation", reviewId, ...YES }))
    .toMatchObject({ ok: true });

  const replacementKey = "same-conversation-new-designation";
  const now = new Date().toISOString();
  expect(beginOrchestratorSeatIntent({ project, conversationId: legatusCaller.conversationId!, clientRequestId: replacementKey,
    mode: "existing", mandate: "Run the project", now }).kind).toBe("begun");
  expect(completeOrchestratorSeatIntent({ project, conversationId: legatusCaller.conversationId!, clientRequestId: replacementKey,
    path: null, preparedAuthCredentialBaseline: null, now }).kind).toBe("activated");

  expect(await h.reads(reviewId)).toMatchObject({ ok: true });
  expect(await h.call(legatusCaller, { action: "publish", digest }))
    .toMatchObject({ ok: false, code: "issue_report_approval_required" });
  expect(h.published).toEqual([]);
});

test.each(["Nia", "Max", "Q", "Orchid Meridian"])("the team directory name %s keeps the exact report waiting for the operator", async name => {
  const project = ensureLegatusProject();
  designate(project, legatusCaller.conversationId!);
  designate(PROJECT, SEAT);
  updateOperatorSettings({ legatus: { enabled: true, changedBy: operator } });
  setIssueReportPolicy(true, operator);
  const { cookie } = claimInstall(teamStore(), name, { surface: "desktop", browser: "other" });
  const h = harness({ repository: () => ownRepository, legatusProject: () => project, memberCookie: cookie });
  const digest = await previewed(h, { ...REPORT, body: `The form showed ${name}.` });
  expect(readIssueReportPreview(digest, sandbox)?.hints).toEqual([
    expect.objectContaining({ class: "person", span: expect.objectContaining({ text: name }) }),
  ]);
  const reviewId = await h.asks(digest);
  expect(await h.reads(reviewId)).toMatchObject({ ok: true });
  expect(await h.as(legatusCaller).callTool("legatus_decide", { clientRequestId: "team-name", reviewId, ...YES }))
    .toMatchObject({ ok: false, code: "legatus_decision_refused" });
  expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: false, code: "issue_report_approval_required" });
  expect(operatorDecisions(PROJECT).decisions.filter(round => !round.decision).map(round => round.id)).toEqual([reviewId]);
  expect(h.published).toEqual([]);
});

test("privacy handover retires duplicate pending forms and keeps Legatus's first decision", async () => {
  const project = ensureLegatusProject();
  const otherProject = "repo-report-other";
  designate(project, legatusCaller.conversationId!);
  designate(PROJECT, SEAT);
  designate(otherProject, OTHER_SEAT);
  updateOperatorSettings({ legatus: { enabled: true, changedBy: operator } });
  setIssueReportPolicy(true, operator);
  const people: string[] = [];
  const h = harness({ repository: () => ownRepository, legatusProject: () => project,
    projects: { [OTHER_SEAT]: otherProject }, readDenyList: () => ({ ...DENY, people }) });
  const digest = unscopedPreview();
  const old = await h.asks(digest);
  const reviewId = await h.asks(digest);
  const waiting = () => operatorDecisions(PROJECT).decisions.filter(round => !round.decision).map(round => round.id);
  expect(waiting()).toEqual([reviewId]);
  expect(pendingSeatAgenda(project, 10).map(item => item.ref)).not.toContain(old);
  expect(await h.reads(reviewId)).toMatchObject({ ok: true });
  expect(await h.as(legatusCaller).callTool("legatus_decide", { clientRequestId: "duplicate-report", reviewId, ...YES }))
    .toMatchObject({ ok: true });
  await settlePrototypeDeliveriesForTests();
  const firstDecision = readLegatusDecisions(5).decisions[0]!;
  expect(firstDecision).toMatchObject({ reviewId, decidedBy: { kind: "legatus" } });
  // Restore an unresolved sibling written by a release before supersession.
  seatRounds.mutateSeatRound(old, round => { delete round.supersededBy; });
  expect(waiting()).toEqual([old]);
  people.push("recipient");
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: false, code: "issue_report_approval_required" });
    expect(waiting()).toEqual([reviewId]);
  }
  expect(() => decidePrototype(request("/api/projects/decisions", {}), null, { reviewId: old, chosen: [], comment: "", ...YES }))
    .toThrow("report form has been replaced");
  expect(h.published).toEqual([]);
  await h.decides(reviewId, YES, process.env.DELEGATUS_OPERATOR_TOKEN);
  expect(readLegatusDecisions(5).decisions[0]).toMatchObject({
    reviewId, at: firstDecision.at, decidedBy: firstDecision.decidedBy, chosen: firstDecision.chosen,
  });
  const other = await h.composes(digest, OTHER_SEAT_CALLER);
  const publish = () => h.call(SEAT_CALLER, { action: "publish", digest });
  await h.decides(other, NO, process.env.DELEGATUS_OPERATOR_TOKEN);
  expect(await publish()).toMatchObject({ ok: false, code: "issue_report_approval_required" });
  await h.decides(other, YES);
  expect(await publish()).toMatchObject({ ok: false, code: "issue_report_approval_required" });
  expect(h.published).toEqual([]);
  await h.decides(other, YES, process.env.DELEGATUS_OPERATOR_TOKEN);
  expect(await publish()).toMatchObject({ ok: true, published: true });
  expect(h.published).toEqual([{ ...REPORT, repository: ownRepository }]);
});

test.each(["form replay", "issue retry", "upgrade"])("retained pending copies converge during %s", async recovery => {
  const project = ensureLegatusProject();
  designate(project, legatusCaller.conversationId!);
  designate(PROJECT, SEAT);
  updateOperatorSettings({ legatus: { enabled: true, changedBy: operator } });
  setIssueReportPolicy(true, operator);
  const h = harness({ repository: () => ownRepository, legatusProject: () => project });
  const digest = await previewed(h);
  const answered = await h.asks(digest);
  expect(await h.reads(answered)).toMatchObject({ ok: true });
  expect(await h.as(legatusCaller).callTool("legatus_decide", { clientRequestId: "first-decision", reviewId: answered, ...YES }))
    .toMatchObject({ ok: true });
  await settlePrototypeDeliveriesForTests();
  const history = readLegatusDecisions(5).decisions;
  expect(history).toMatchObject([{ reviewId: answered }]);
  const waiting = () => operatorDecisions(PROJECT).decisions.filter(round => !round.decision).map(round => round.id);
  const agenda = () => pendingSeatAgenda(project, 10).filter(item => item.reportDigest === digest).map(item => item.ref);
  const ask = () => h.as(SEAT_CALLER).callTool("publish_prototype_review", { clientRequestId: "retained-old", issueReport: digest });
  const old = await ask();
  if (!old.ok) throw new Error(old.error);
  const oldId = resolvePrototypeReviewId(loadSeatRounds(PROJECT), old.reviewId as string)!;
  const latest = await h.asks(digest);
  seatRounds.mutateSeatRound(oldId, round => { delete round.supersededBy; });
  const db = new Database(path.join(privacyState, "state.sqlite"));
  try { db.query("UPDATE seat_agenda SET pending = 1 WHERE ref = ? AND kind = 'legatus-question'").run(oldId); }
  finally { db.close(); }
  expect(waiting()).toEqual([oldId, latest]);
  expect(agenda()).toEqual([oldId, latest]);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (recovery === "form replay") expect(await ask()).toMatchObject({ ok: true, reviewId: old.reviewId });
    else if (recovery === "issue retry") {
      expect(await h.call(SEAT_CALLER, { action: "publish", digest }))
        .toMatchObject({ ok: false, code: "issue_report_approval_required", details: { reason: "not_answered" } });
    } else seatRounds.reconcilePendingIssueReportForms();
    expect(waiting()).toEqual([latest]);
    expect(agenda()).toEqual([latest]);
  }
  expect(readLegatusDecisions(5).decisions).toEqual(history);
  expect(h.published).toEqual([]);
});

test("replaying a settled MCP form receipt still retires retained duplicate forms", async () => {
  const project = ensureLegatusProject();
  designate(project, legatusCaller.conversationId!);
  designate(PROJECT, SEAT);
  // The seat is a live conversation, so a settled receipt replays before dispatch.
  const h = harness({ repository: () => ownRepository, workspaceFence: true, liveSeats: [SEAT] });
  const digest = await previewed(h);
  const receipts = new MemoryMcpReceiptStore();
  const seat = h.as(SEAT_CALLER, receipts);
  const replayArgs = { clientRequestId: "settled-form-replay", issueReport: shortId(digest) };
  const original = await seat.callTool("publish_prototype_review", replayArgs);
  expect(original).toMatchObject({ ok: true });
  if (!original.ok) throw new Error(original.error);
  const originalId = resolvePrototypeReviewId(loadSeatRounds(PROJECT), original.reviewId as string)!;
  const replacementId = await h.asks(digest);
  seatRounds.mutateSeatRound(originalId, round => { delete round.supersededBy; });
  expect(operatorDecisions(PROJECT).decisions.filter(round => !round.decision).map(round => round.id).sort())
    .toEqual([originalId, replacementId].sort());

  expect(await seat.callTool("publish_prototype_review", replayArgs))
    .toMatchObject({ ok: true, replayed: true });
  expect(operatorDecisions(PROJECT).decisions.filter(round => !round.decision).map(round => round.id)).toEqual([replacementId]);
});

test("the fenced HTTP MCP reads exact report text only within the assigned Legatus workspace", async () => {
  const project = ensureLegatusProject();
  const foreign = "repo-report-other";
  const copyProject = "repo-report-copy";
  const copySeat = { ...SEAT_CALLER, conversationId: "conversation_copy_seat" };
  const store = teamStore();
  const { member: owner, cookie } = claimInstall(store, "Workspace Owner", { surface: "desktop", browser: "other" });
  const member = { ...owner, id: "m_workspace_report_fixture", name: "Workspace Member", role: "member" as const };
  store.insertMember(member);
  const allowed = `w_${"1".repeat(32)}`;
  const excluded = `w_${"2".repeat(32)}`;
  createWorkspace(store, owner, { id: allowed, name: "First workspace", projects: [PROJECT, copyProject] });
  createWorkspace(store, owner, { id: excluded, name: "Second workspace", projects: [foreign] });
  store.putWorkspaceMember(allowed, member.id, "manager", owner.id, new Date().toISOString());
  // A member's Legatus is bound to every workspace the member holds, as production designates it.
  designate(project, legatusCaller.conversationId!, { workspaceId: MEMBER_WORKSPACE_SET, memberId: member.id });
  designate(PROJECT, SEAT);
  designate(foreign, OTHER_SEAT);
  designate(copyProject, copySeat.conversationId);
  updateOperatorSettings({ legatus: { enabled: true, changedBy: operator } });
  setIssueReportPolicy(true, operator);
  const h = harness({ repository: () => ownRepository, legatusProject: () => project, memberCookie: cookie, workspaceFence: true,
    projects: { [OTHER_SEAT]: foreign, [copySeat.conversationId]: copyProject, [legatusCaller.conversationId!]: project } });
  const digest = await previewed(h);
  const reviewId = await h.asks(digest);
  const foreignReport = { ...REPORT, title: "Synthetic private workspace report title", body: "A distinct draft from the second workspace." };
  const foreignDigest = await previewed(h, foreignReport, OTHER_SEAT_CALLER);
  const foreignReview = await h.asks(foreignDigest, OTHER_SEAT_CALLER);
  const foreignShow = await h.call(SEAT_CALLER, { action: "show", digest: foreignDigest });
  expect(foreignShow).toMatchObject({ ok: false, code: "issue_report_project_forbidden" });
  expect(JSON.stringify(foreignShow)).not.toContain(foreignReport.title);
  const foreignForm = await h.as(SEAT_CALLER).callTool("publish_prototype_review", {
    clientRequestId: "foreign-workspace-form", issueReport: foreignDigest,
  });
  expect(foreignForm).toMatchObject({ ok: false });
  expect(loadSeatRounds(PROJECT).some(round => round.questions?.[0]?.options[0]?.label.includes(foreignDigest))).toBe(false);
  expect(readIssueReportPreview(foreignDigest, sandbox)?.project).toBe(foreign);
  const service = h.as(legatusCaller);
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const { setMcpHttpDependenciesForTests } = await import("./http");
  const { POST } = await import("@/app/api/mcp/route");
  setMcpHttpDependenciesForTests({ service: async () => service, conversationForCapability: () => legatusCaller.conversationId! });
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => POST(new NextRequest(req)) });
  const client = new Client({ name: "workspace-report-fixture", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${listener.port}/api/mcp`), {
      requestInit: { headers: { "x-llv-spawn-capability": "a".repeat(43) } },
    }));
    const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })).structuredContent;
    const choice = { reviewId, ...YES };
    expect(await call("legatus_decide", { ...choice, clientRequestId: "before-preview" })).toMatchObject({ ok: false });
    expect(await call("issue_report", { action: "show", digest, clientRequestId: "unscoped-show" }))
      .toMatchObject({ ok: false, code: "workspace_forbidden" });
    const outside = await call("read_prototype_review", { reviewId: foreignReview });
    expect(outside).toMatchObject({ ok: false, code: "workspace_forbidden" });
    expect(JSON.stringify(outside)).not.toContain(foreignReport.body);
    expect(reportStore.issueReportWasShown(foreignDigest, legatusCaller.conversationId!, sandbox)).toBe(false);
    const read = { reviewId, clientRequestId: "scoped-preview" };
    expect(await call("read_prototype_review", read))
      .toMatchObject({ ok: true, issueReportPreview: { digest, ...REPORT } });
    expect(h.published).toEqual([]);
    expect(await call("legatus_decide", { ...choice, clientRequestId: "after-preview" })).toMatchObject({ ok: true });
    await settlePrototypeDeliveriesForTests();
    expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, published: true });
    expect(h.published).toEqual([{ ...REPORT, repository: ownRepository }]);
    placeProject(store, owner, PROJECT, excluded);
    const replay = await call("read_prototype_review", read);
    expect(replay).toMatchObject({ ok: false, code: "workspace_forbidden" });
    expect(replay).not.toHaveProperty("issueReportPreview");
  } finally {
    await client.close();
    listener.stop(true);
    setMcpHttpDependenciesForTests(null);
  }
}, 30_000);

test.each([false, true])("rotation during claim admission refuses a saved human answer with operator proof %s", async proved => {
  const project = ensureLegatusProject();
  designate(project, legatusCaller.conversationId!);
  const h = harness({ repository: () => ownRepository, projects: { [legatusCaller.conversationId!]: project } });
  const digest = await previewed(h, REPORT, legatusCaller);
  const reviewId = await h.asks(digest, legatusCaller);
  await h.decides(reviewId, YES, proved ? process.env.DELEGATUS_OPERATOR_TOKEN : undefined);
  const consent = seatRounds.issueReportConsent;
  const admission = spyOn(seatRounds, "issueReportConsent").mockImplementationOnce((...args) => {
    designate(project, OTHER_SEAT);
    return consent(...args);
  });
  try {
    expect(await h.call(legatusCaller, { action: "publish", digest })).toMatchObject({ ok: false, code: "issue_report_approval_required" });
    expect(admission).toHaveBeenCalledTimes(1);
    expect(readIssueReportPreview(digest, sandbox)?.state).toBe("preview");
    expect(h.published).toEqual([]);
  } finally { admission.mockRestore(); }
});

test.each(["publish twice", "text changed", "target changed", "policy revoked", "installation disabled", "new hint", "operator amends"] as const)(
  "Legatus approves its exact preview and the publication claim checks it again: %s", async change => {
    const project = ensureLegatusProject();
    designate(project, legatusCaller.conversationId!);
    updateOperatorSettings({ legatus: { enabled: true, changedBy: operator } });
    const policy = setIssueReportPolicy(true, operator);
    const deny = { ...DENY, local: [] as string[] };
    let repository = ownRepository;
    let duringCheck: (() => void) | undefined;
    const h = harness({ repository: () => repository, readDenyList: () => { duringCheck?.(); return deny; }, projects: { [legatusCaller.conversationId!]: project } });
    const digest = await previewed(h, REPORT, legatusCaller);
    const reviewId = await h.asks(digest, legatusCaller);
    const service = h.as(legatusCaller);
    const input = { clientRequestId: "approve-report", reviewId, ...YES };
    expect(await service.callTool("legatus_decide", { ...input, clientRequestId: "global-show-only" })).toMatchObject({ ok: false });
    expect(await h.reads(reviewId)).toMatchObject({ ok: true });
    expect(await service.callTool("legatus_decide", input)).toMatchObject({ ok: true });
    expect(await service.callTool("legatus_decide", input)).toMatchObject({ ok: true, replayed: true });
    await settlePrototypeDeliveriesForTests();
    const approvedBy = { kind: "legatus", conversationId: legatusCaller.conversationId };
    expect(loadSeatRounds(project)[0]!.decision).toMatchObject({
      decidedBy: approvedBy, issueReportApproval: { digest, repository, policyRevision: policy.revision },
    });
    if (change === "text changed") duringCheck = () => {
      const file = path.join(sandbox, `${digest}.json`);
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), body: "Edited after approval." }));
    };
    if (change === "target changed") duringCheck = () => { repository = REPOSITORY; };
    if (change === "policy revoked") duringCheck = () => {
      setIssueReportPolicy(false, operator);
      setIssueReportPolicy(true, operator);
    };
    if (change === "installation disabled") updateOperatorSettings({ legatus: { enabled: false, changedBy: operator } });
    if (change === "new hint") deny.local.push("recipient");
    if (change === "operator amends") await h.decides(reviewId, NO);
    const publish = () => h.call(legatusCaller, { action: "publish", digest });
    if (change !== "publish twice") {
      expect(await publish()).toMatchObject({ ok: false });
      if (change === "new hint") {
        deny.local.length = 0;
        expect(await publish()).toMatchObject({ ok: false, code: "issue_report_approval_required" });
        expect((await h.call(legatusCaller, { action: "show", digest })).hints).toEqual(expect.arrayContaining([expect.objectContaining({ class: "host" })]));
        const pending = operatorDecisions(project).decisions.filter(round => !round.decision);
        expect(readLegatusDecisions(5).decisions.map(row => row.reviewId)).toEqual([reviewId]);
        expect(pending.map(round => round.id)).toEqual([reviewId]);
        await h.decides(reviewId);
        expect(await publish()).toMatchObject({ ok: false, code: "issue_report_approval_required" });
        await h.decides(reviewId, YES, process.env.DELEGATUS_OPERATOR_TOKEN);
        expect(await publish()).toMatchObject({ ok: true, published: true });
        expect(h.published).toHaveLength(1);
        return;
      }
      expect(h.published).toEqual([]);
      return;
    }
    expect(await publish()).toMatchObject({ ok: true, published: true });
    expect(await publish()).toMatchObject({ ok: true, replay: true });
    expect(h.published).toEqual([{ ...REPORT, repository }]);
    expect(readIssueReportPreview(digest, sandbox)?.publication).toMatchObject({
      by: legatusCaller.conversationId, approvedBy, approvalPolicy: "legatus-issue-report", policyRevision: policy.revision,
      textHash: digest, repository, reviewId, issueUrl: ISSUE_URL.replace(REPOSITORY, repository),
    });
  });

test("hints alone retain locations without retaining draft text", async () => {
  const match = "sampleword";
  const report = { title: "Draft", body: "A sampleword occurrence" };
  const h = harness({ deny: { ...DENY, people: [match] } });
  const file = path.join(privacyState, "hint-receipts.sqlite");
  const args = { clientRequestId: "draft-check", action: "hints", ...report };
  for (const replayed of [false, true]) {
    const receipts = new SqliteMcpReceiptStore(file);
    try {
      const result = await h.as(REPORTER, receipts).callTool("issue_report", args);
      if (!result.ok) throw new Error(result.error);
      expect(result.replayed).toBe(replayed);
      expect(result.hints).toContainEqual(expect.objectContaining({ class: "person", span: { start: 2, end: 12, text: match } }));
    } finally { receipts.close(); }
  }
  const database = new Database(file, { readonly: true });
  try {
    const rows = database.query("SELECT result_json FROM mcp_receipts").all();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(match);
  } finally { database.close(); }
  const files = fs.readdirSync(sandbox, { recursive: true, encoding: "utf8" })
    .filter(entry => !fs.lstatSync(path.join(sandbox, entry)).isDirectory());
  expect(files).toEqual([issueReportDigest(report) + ".privacy-review.json"]);
  const retained = fs.readFileSync(path.join(sandbox, files[0]!), "utf8");
  expect(retained).not.toContain(match);
  expect(JSON.parse(retained).hints).toEqual([{ class: "person", where: "body", reading: "written", start: 2, end: 12 }]);
});

test("repeat previews accumulate a source warning and a later private name", async () => {
  let available = false;
  const h = harness({ readDenyList: () => {
    if (!available) throw new Error("unavailable");
    return { ...DENY, people: ["recipient"] };
  } });
  const first = await h.call(REPORTER, { action: "preview", ...REPORT });
  expect(first.hintWarnings).toHaveLength(1);
  available = true;
  const repeat = await h.call(REPORTER, { action: "preview", ...REPORT });
  expect(repeat).toMatchObject({ hints: expect.arrayContaining([expect.objectContaining({ class: "person" })]), hintWarnings: first.hintWarnings });
  expect(await h.call(SEAT_CALLER, { action: "show", digest: first.digest })).toMatchObject({ hints: repeat.hints, hintWarnings: first.hintWarnings });
});

test.each(["declined digest", "hints only", "conflict before decision", "conflict before claim", "withdrawn", "hint after approver rotation", "amendment at admission", "lesson at admission", "name at admission", "unread digest", "reporter flagged", "legacy eviction", "clean"] as const)(
  "a separate publishing seat observes the report's current authority and privacy evidence: %s", async change => {
    const project = ensureLegatusProject();
    designate(project, legatusCaller.conversationId!);
    designate(PROJECT, SEAT);
    updateOperatorSettings({ legatus: { enabled: true, changedBy: operator } });
    setIssueReportPolicy(true, operator);
    let ownership = project;
    const people: string[] = [];
    const h = harness({ legatusProject: () => ownership, privacyRead: change === "name at admission" ? async () => {} : undefined, repository: () => ownRepository, readDenyList: () => ({ ...DENY, people }) });
    const digest = await previewed(h);
    let reviewId = await h.asks(digest);
    expect(pendingSeatAgenda(project, 10).find(item => item.ref === reviewId)?.reportDigest).toBe(digest);
    if (change === "unread digest") {
      const other = await previewed(h, { ...REPORT, body: "Another report." });
      expect(await h.reads(await h.asks(other))).toMatchObject({ ok: true });
    } else expect(await h.reads(reviewId)).toMatchObject({ ok: true });
    if (change === "reporter flagged") {
      await h.call(REPORTER, { action: "preview", ...REPORT, privacyJudgment: { ...JUDGMENT, disposition: "operator-review" } });
      await previewed(h);
      expect(readIssueReportPreview(digest, sandbox)?.privacyJudgment?.disposition).toBe("operator-review");
      expect(pendingSeatAgenda(project, 10).some(item => item.ref === reviewId)).toBe(false);
    }
    if (change === "legacy eviction") {
      await h.decides(reviewId, NO);
      // Reproduce the persisted upgrade boundary. Only the preview and an
      // eviction identity survived. Earlier releases had no consent ledger.
      const declined = loadSeatRounds(PROJECT).find(round => round.id === reviewId)!;
      for (let i = 0; i < SEAT_ROUNDS_LIMIT; i++) {
        tick();
        const id = "pr_" + i.toString(16).padStart(32, "0");
        insertSeatRound({ ...declined, id, publicationKey: id, questions: [], title: "Other form", createdAt: new Date().toISOString() });
      }
      expect(loadEvictedSeatRoundIdentities(PROJECT).some(row => row.id === reviewId)).toBe(true);
      const file = path.join(sandbox, digest + ".json");
      const preview = JSON.parse(fs.readFileSync(file, "utf8"));
      delete preview.consentTracked;
      fs.writeFileSync(file, JSON.stringify(preview));
      const db = new Database(path.join(privacyState, "state.sqlite"));
      try {
        db.query("DELETE FROM state_rows WHERE collection='issue-report-consent' AND row_key=?").run(digest);
      } finally { db.close(); }
      reviewId = await h.asks(digest);
      expect(await h.reads(reviewId)).toMatchObject({ ok: true });
    }
    if (change === "declined digest") {
      await h.decides(reviewId, NO);
      reviewId = await h.asks(digest);
      expect(await h.reads(reviewId)).toMatchObject({ ok: true });
    }
    if (change === "hints only") {
      people.push("recipient");
      const observed = await h.call(REPORTER, { action: "hints", ...REPORT });
      expect(observed.hints).toEqual(expect.arrayContaining([expect.objectContaining({ class: "person" })]));
      people.length = 0;
    }
    if (change === "conflict before decision") ownership = PROJECT;
    const answer = await h.as(legatusCaller).callTool("legatus_decide", { clientRequestId: "decide-report", reviewId, ...YES });
    const canDecide = !["declined digest", "hints only", "conflict before decision", "unread digest", "reporter flagged", "legacy eviction"].includes(change);
    expect(answer.ok).toBe(canDecide);
    await settlePrototypeDeliveriesForTests();
    if (change === "conflict before claim") ownership = PROJECT;
    if (change === "withdrawn") {
      const target = { kind: "prototype" as const, taskId: null, reviewId };
      expect((await dismissAttention(target, { kind: "operator", surface: "desktop" })).dismissed).toEqual([target]);
    }
    if (change === "hint after approver rotation") {
      designate(project, OTHER_SEAT);
      people.push("recipient");
    }
    const original = settings.withLegatusDecisionSetting;
    const admission = spyOn(settings, "withLegatusDecisionSetting").mockImplementationOnce(commit => {
      if (change === "amendment at admission") {
        decidePrototype(request("/api/projects/decisions", {}), null, { reviewId, chosen: [], comment: "", ...NO });
      }
      if (change === "name at admission") {
        fs.writeFileSync(path.join(privacyState, "copilot-accounts.json"), JSON.stringify({
          version: 1, active: null, accounts: [{ id: "fixture", label: "recipient", createdAt: 0 }],
        }));
      }
      if (change === "lesson at admission") {
        roleMemoryCollection(true)!.boundedPatch(1, tx => tx.put({
          kind: "rule", id: "r_report_admission", scope: "machine", rule: "A reviewer stage waited on a message that never arrived.", why: "", state: "active", hints: [],
          source: { project: PROJECT, pipelineId: "fixture", stageId: "build", attempt: 1, roleId: "builder", fixRound: false, conversationId: SEAT },
          createdAt: new Date().toISOString(), changedAt: new Date().toISOString(),
        }));
      }
      return original(commit);
    });
    const takeClaim = reportStore.claimIssueReportPublication;
    const claim = spyOn(reportStore, "claimIssueReportPublication").mockImplementation((...args) => {
      const peer = new Database(path.join(privacyState, "state.sqlite"));
      try {
        peer.exec("PRAGMA busy_timeout=0");
        expect(() => peer.exec("BEGIN IMMEDIATE")).toThrow(/locked|busy/i);
      } finally { peer.close(); }
      return takeClaim(...args);
    });
    try {
      expect((await h.call(SEAT_CALLER, { action: "publish", digest })).ok).toBe(change === "clean");
      expect(h.published).toHaveLength(change === "clean" ? 1 : 0);
      if (change === "withdrawn") expect(claim).not.toHaveBeenCalled();
      if (change === "name at admission") expect(readIssueReportPreview(digest, sandbox)?.hints).toContainEqual(expect.objectContaining({ class: "account" }));
      if (change === "lesson at admission") expect(readIssueReportPreview(digest, sandbox)?.hints?.length).toBeGreaterThan(0);
    } finally { claim.mockRestore(); admission.mockRestore(); }
    if (change === "hint after approver rotation") {
      people.length = 0;
      expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: false, details: { reason: "not_answered" } });
      expect(operatorDecisions(PROJECT).decisions.filter(round => !round.decision).map(round => round.id)).toEqual([reviewId]);
      expect(readLegatusDecisions(5).decisions).toMatchObject([{ reviewId, decidedBy: { kind: "legatus", conversationId: legatusCaller.conversationId } }]);
      expect(h.published).toEqual([]);
    }
    if (change === "withdrawn") {
      expect(readIssueReportPreview(digest, sandbox)?.state).toBe("preview");
      expect(loadSeatRounds(PROJECT).find(round => round.id === reviewId)?.decision?.decidedBy?.kind).toBe("legatus");
    }
    if (change === "declined digest" || change === "legacy eviction") {
      await h.decides(reviewId, YES, process.env.DELEGATUS_OPERATOR_TOKEN);
      expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: true, published: true });
    }
  }, 30_000);

test.each(["Copilot", "Telegram", "team directory"] as const)("a %s name committed during reservation reopens the operator form", async source => {
  const project = ensureLegatusProject();
  designate(project, legatusCaller.conversationId!);
  designate(PROJECT, SEAT);
  updateOperatorSettings({ legatus: { enabled: true, changedBy: operator } });
  setIssueReportPolicy(true, operator);
  const bot = new TelegramBotStore(path.join(privacyState, "telegram", "bot.sqlite"));
  try {
    const h = harness({ repository: () => ownRepository, legatusProject: () => project, controlRead: async url => {
      const params = new URL(url, "http://fixture.invalid").searchParams;
      if (params.get("op") === "chats") return { chats: bot.chats().map(row => ({ chat: row.chatId })) };
      return { ...bot.messagesPage(params.get("chat")!, { limit: 100, maxChars: 1 }) };
    } });
    const report = source === "team directory" ? { ...REPORT, body: "The form showed Nia." } : REPORT;
    const digest = await previewed(h, report);
    const reviewId = await h.asks(digest);
    expect(await h.reads(reviewId)).toMatchObject({ ok: true });
    expect(await h.as(legatusCaller).callTool("legatus_decide", { clientRequestId: "approve-clean-report", reviewId, ...YES })).toMatchObject({ ok: true });
    await settlePrototypeDeliveriesForTests();
    const reserve = reportStore.claimIssueReportPublication;
    const claim = spyOn(reportStore, "claimIssueReportPublication").mockImplementationOnce((...args) => {
      const reserved = reserve(...args);
      expect(reserved).toBe(true);
      if (source === "Copilot") {
        const file = path.join(privacyState, "copilot-accounts.json");
        fs.writeFileSync(file + ".tmp", JSON.stringify({ version: 1, active: null, accounts: [{ id: "fixture", label: "recipient", createdAt: 0 }] }));
        fs.renameSync(file + ".tmp", file);
      } else if (source === "Telegram") {
        bot.applyUpdates([{ update_id: 1, message: { message_id: 1, date: Math.floor(Date.now() / 1000),
          chat: { id: -42, type: "group" }, from: { id: 42, first_name: "recipient" }, text: "Hello" } }], new Date());
      } else {
        claimInstall(teamStore(), "Nia", { surface: "desktop", browser: "other" });
      }
      return reserved;
    });
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await h.call(SEAT_CALLER, { action: "publish", digest })).toMatchObject({ ok: false, code: "issue_report_approval_required" });
      }
      expect(claim).toHaveBeenCalledTimes(1);
      expect(h.published).toEqual([]);
      expect(readIssueReportPreview(digest, sandbox)).toMatchObject({ state: "preview",
        hints: expect.arrayContaining([expect.objectContaining({ class: source === "Copilot" ? "account" : "person" })]) });
      expect(operatorDecisions(PROJECT).decisions.filter(round => !round.decision).map(round => round.id)).toEqual([reviewId]);
    } finally { claim.mockRestore(); }
  } finally { bot.close(); }
}, 30_000);
