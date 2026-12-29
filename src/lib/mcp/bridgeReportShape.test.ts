import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/*
 * docs/design/orchestrator-reports.md §5.2, §5.5: the designated seat's report
 * is filed as a summary and sections, rendered once into the bridge copy and
 * the Telegram copy, scrubbed of private information, and posted to the
 * project's chat through the bot service, idempotently and silently.
 */

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-bridge-report-shape-"));
const OLD_STATE = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(SANDBOX, "state");

const { appendBridgeReports, readBridgeReportLog, readBridgeChannel, resetBridgeCollectionsForTests, scopedReportId } = await import("@/lib/bridge/store");
const { persistProjectAliases, resetProjectAliasesForTests } = await import("@/lib/projects/aliases");
const { persistedBridgeReportRowsText } = await import("@/lib/bridge/storeFixture");
const { recordDeploySnapshot, resetTaskChangeCollectionsForTests } = await import("@/lib/bridge/taskChanges");
const { resetProjectSettingsForTests, setBridgeReports, setReportTelegram } = await import("@/lib/projects/settings");
const { TelegramBotError, TelegramBotService, productionTelegramBotDependencies } = await import("@/lib/telegram/bot/service");
const { FakeBotTransport, fakeBotToken, ok, refused, unreachable } = await import("@/lib/telegram/bot/fakeTransport");
const { createBotApiTransport } = await import("@/lib/telegram/bot/transport");
const { telegramBotFailure } = await import("@/lib/telegram/bot/http");
const { decodeHTML } = await import("entities");
const { productionViewerControlDependencies, viewerMcpBindings } = await import("./bindings");
const { createMcpToolService, MemoryMcpReceiptStore } = await import("./server");

import type { BoardTask } from "@/lib/tasks/types";
import type { CallerAttribution, ReportTelegramSend } from "./bindings";
import type { McpToolResult } from "./server";

const MANAGER: CallerAttribution = { kind: "manager", conversationId: "conversation_mgr", role: "orchestrator" };
const WORKER: CallerAttribution = { kind: "agent", conversationId: "conversation_builder", role: "builder" };
const PROJECT = "repo-project-a";
const OTHER = "repo-project-b";
/* Invented chat; no such group exists. */
const TEAM = { id: -1000000000101, type: "supergroup", title: "Team Reports" };
const LOUNGE = { id: -1000000000202, type: "supergroup", title: "Design Lounge" };
const NOW = new Date("2026-09-25T18:45:00Z");
/* A deployment id, assembled at run time: a UUID written out is what the
   publication gate refuses in a committed file. */
const deploymentId = (head: string) => [head, "0000", "4000", "8000", "0".repeat(12)].join("-");

let transport: InstanceType<typeof FakeBotTransport>;
let sendingTransport: InstanceType<typeof FakeBotTransport> | null = null;
let wireTransport: ReturnType<typeof createBotApiTransport> | null = null;
let wireControl = false;
let bot: InstanceType<typeof TelegramBotService>;
let locale: "en" | "uk" | null = "en";
let tasks: BoardTask[] = [];

function newBot(overrides: Partial<ReturnType<typeof productionTelegramBotDependencies>> = {}) {
  return new TelegramBotService({
    ...productionTelegramBotDependencies(), ...overrides,
    transportFor: token => token.split(":")[0] === "5151515" && sendingTransport ? sendingTransport : wireTransport ?? transport,
    now: () => NOW,
    sleep: async () => {},
    conversationTitle: () => null,
  });
}

async function connectTeamChat() {
  transport.script("getMe", ok({ id: 4242424, is_bot: true, first_name: "Report Bot", username: "report_test_bot", can_join_groups: true, can_read_all_group_messages: false }));
  await bot.connect(fakeBotToken());
  await bot.stopPoller();
  transport.script("getUpdates", ok([
    { update_id: 1, my_chat_member: { chat: TEAM as never, date: 1, new_chat_member: { status: "administrator" } } },
  ]));
  await bot.pollOnce(new AbortController().signal);
  bot.setChat(String(TEAM.id), "team-reports", true);
}

/** A second chat agents may post in, after `connectTeamChat`. */
async function allowLoungeChat() {
  transport.script("getUpdates", ok([
    { update_id: 2, my_chat_member: { chat: LOUNGE as never, date: 2, new_chat_member: { status: "administrator" } } },
  ]));
  await bot.pollOnce(new AbortController().signal);
  bot.setChat(String(LOUNGE.id), "design-lounge", true);
}

/** What the Viewer's bot agent route does with the binding's post. */
async function sendThroughBot(input: ReportTelegramSend) {
  try {
    const answer = await bot.send({ conversationId: MANAGER.conversationId, clientRequestId: input.clientRequestId, chat: input.chat, text: input.html, topicId: input.topicId, format: "html", silent: true });
    return { ok: true as const, messageIds: answer.messageIds };
  } catch (error) {
    if (error instanceof TelegramBotError) return { ok: false as const, code: error.code, message: error.message };
    throw error;
  }
}

/* The Viewer control a binding reads the bot's chats through, answered from
   the test bot and refusing everything else, so a revision that still looks
   the chat list up sees the one allowed chat without a network. */
const BOT_CONTROL = {
  get: async (pathname: string) => {
    if (pathname !== "/api/telegram/bot/agent?op=chats") throw new Error(`unexpected Viewer control read ${pathname}`);
    return { chats: bot.listChats().chats.map((chat) => ({ chat: chat.chat, postAllowed: chat.postAllowed })) };
  },
  post: async (pathname: string) => { throw new Error(`unexpected Viewer control write ${pathname}`); },
};

function serviceAs(attribution: CallerAttribution, project = PROJECT, seatProject = project) {
  const bindings = viewerMcpBindings(undefined, wireControl ? productionViewerControlDependencies(true) : BOT_CONTROL, {
    callerAttribution: () => attribution,
    callerProject: () => project,
    authorizedSeats: () => [{ conversationId: MANAGER.conversationId!, path: null, project: seatProject }],
    operatorLocale: () => locale,
    operatorTimeZone: () => "Europe/Kyiv",
    publicDenyList: () => ({ accounts: ["account-b"], people: ["Person Bee"], local: [], projects: [{ repository: "someone/other-repo", names: ["other-repo"] }] }),
    ...(wireControl ? {} : { sendReportTelegram: sendThroughBot }),
    listTaskRecords: () => tasks,
    loadTasks: () => tasks,
  } as never);
  return createMcpToolService(bindings, new MemoryMcpReceiptStore());
}

type ReportAnswer = McpToolResult & {
  recorded?: boolean;
  alreadyRecorded?: boolean;
  seq?: number;
  reportId?: string;
  warnings?: string[];
  destinations?: { bridge: { seq: number }; telegram?: { chat: string; state: string; messageIds?: number[]; code?: string; retryable?: boolean; message?: string } };
  code?: string;
  error?: string;
};

let counter = 0;
async function file(args: Record<string, unknown>, as: CallerAttribution = MANAGER, project = PROJECT): Promise<ReportAnswer> {
  counter += 1;
  return await serviceAs(as, project).callTool("bridge_report", { clientRequestId: `rep-${counter}`, class: "status", ...args }) as ReportAnswer;
}

beforeEach(async () => {
  counter = 0;
  fs.rmSync(process.env.LLV_STATE_DIR!, { recursive: true, force: true });
  resetBridgeCollectionsForTests();
  resetTaskChangeCollectionsForTests();
  resetProjectSettingsForTests();
  resetProjectAliasesForTests();
  readBridgeReportLog(); readBridgeChannel();
  locale = "en";
  tasks = [];
  transport = new FakeBotTransport();
  sendingTransport = null;
  bot = newBot();
});
afterEach(async () => {
  const { shutdownTaskPageWorker } = await import("@/lib/links/taskPageWorker");
  await shutdownTaskPageWorker();
  await bot.remove();
});
afterAll(() => {
  if (OLD_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = OLD_STATE;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

test("a summary and sections are stored as the rendered bridge copy, with no warning when the report is clean", async () => {
  const answer = await file({
    key: "digest:2026-09-25T15:30",
    summary: "Two lanes running, nothing needed from you.",
    sections: { inProgress: ["the large board's scroll speed: measuring, then the fix", "part 2 of the first-run flow (#2166): the build is running"], queued: ["find out why agent turns hang"] },
  });
  expect(answer.ok).toBe(true);
  expect(answer.recorded).toBe(true);
  expect(answer.warnings).toEqual([]);
  const row = readBridgeReportLog().reports[0]!;
  expect(answer.destinations).toEqual({ bridge: { seq: row.seq } });
  expect(row.id).toBe(scopedReportId(PROJECT, "digest:2026-09-25T15:30"));
  const lines = row.body.split("\n");
  expect(lines[0]).toStartWith("🕒 ");
  expect(lines[0]).toContain(" · status · ");
  expect(lines[1]).toBe("Two lanes running, nothing needed from you.");
  expect(row.body).toContain("🛠 In progress\n• the large board's scroll speed: measuring, then the fix");
  expect(row.body).toContain("⏳ Next\n• find out why agent turns hang");
  expect(row.telegram).toBeUndefined();
});

test("a voice-correlated report whose items the display copy drops or counts keeps them whole beside it, for the voice; a clean report keeps no second copy", async () => {
  const long = `the review lane finished its second round and ${"found the same two notes in the transcript relay again, ".repeat(4).trim()}`;
  const queued = ["one", "two", "three", "four", "five", "six"];
  const answer = await file({ key: "voice-answer", class: "completed", correlatesDirective: "voice-fixture", summary: "Answer to the voice.", sections: { merged: [long, "short item"], queued } });
  expect(answer.recorded).toBe(true);
  expect(answer.warnings!.some((warning) => warning.includes("over 200 characters dropped"))).toBe(true);
  const row = readBridgeReportLog().reports[0]!;
  expect(row.body).not.toContain(long);
  expect(row.correlatesDirective).toBe("voice-fixture");
  expect(row.complete).toEqual({ summary: "Answer to the voice.", sections: [{ heading: "Merged, goes out with the next deploy", items: [long, "short item"] }, { heading: "Next", items: queued }] });
  await file({ key: "clean", summary: "Nothing cut.", sections: { queued: ["one"] } });
  expect(readBridgeReportLog().reports[1]!.complete).toBeUndefined();
});

test.each([200, 201])("a decision of %i UTF-16 units reaches Telegram only when it fits the display limit", async length => {
  await connectTeamChat();
  setReportTelegram(PROJECT, { chat: "team-reports", name: "Delegatus" }, "operator");
  const decision = "я".repeat(length - 2) + "🧭";
  transport.script("sendMessage", ok({ message_id: 77, chat: TEAM, date: 1 }));
  const answer = await file({ key: `decision-${length}`, class: "question", summary: "Choose the next step.", sections: { decision: [decision] } });
  expect(answer).toMatchObject({ ok: true, recorded: true });
  const row = readBridgeReportLog().reports[0]!;
  const posts = transport.callsOf("sendMessage");
  expect(posts).toHaveLength(1);
  if (length === 200) {
    expect(row.body).toContain(decision);
    expect(row.telegram!.html).toContain(decision);
    expect(JSON.stringify(posts)).toContain(decision);
    expect(answer.warnings?.some(warning => warning.includes("over 200 characters dropped")) ?? false).toBe(false);
  } else {
    expect(row.body).not.toContain(decision);
    expect(row.telegram!.html).not.toContain(decision);
    expect(JSON.stringify(posts)).not.toContain(decision);
    expect(row.complete?.sections).toContainEqual({ heading: "Needs a decision", items: [decision] });
    expect(answer.warnings!.some(warning => warning.includes("1 item(s) over 200 characters dropped"))).toBe(true);
  }
});

test("a report too large to relay whole is refused with a request to split it: nothing is stored, posted or shortened", async () => {
  await connectTeamChat();
  setReportTelegram(PROJECT, { chat: "team-reports", name: "Delegatus" }, "operator");
  const many = Array.from({ length: 60 }, (_, index) => `пункт ${index + 1}: ${"я".repeat(190)}`.slice(0, 199));
  const answer = await file({ key: "too-large", class: "completed", correlatesDirective: "voice-fixture", summary: "Багато пунктів.", sections: { inProgress: many } });
  expect(answer.ok).toBe(false);
  expect(answer.code).toBe("report_too_large");
  expect(answer.error).toContain("Split it into several reports");
  expect(readBridgeReportLog().reports).toEqual([]);
  expect(transport.callsOf("sendMessage")).toHaveLength(0);
  // Split in four, each part is relayed whole, the last item included.
  for (const [index, half] of [0, 15, 30, 45].map((from) => many.slice(from, from + 15)).entries())
    expect((await file({ key: `split-${index}`, class: "completed", correlatesDirective: "voice-fixture", summary: `Частина ${index + 1}.`, sections: { inProgress: half } })).recorded).toBe(true);
  const { voiceReportText } = await import("@/lib/voiceCompanion/reportSpeech");
  const spoken = readBridgeReportLog().reports.map((row) => voiceReportText(row)).join("\n");
  for (const item of many) expect(spoken).toContain(item);
});

test("complete report byte boundary preserves multibyte text and refuses one extra byte with its count", async () => {
  const { completeBytes } = await import("@/lib/bridge/reportComplete");
  const summary = "Boundary report";
  const prefix = "я 🧭e\u0301 ".repeat(500);
  const overhead = completeBytes({ summary, sections: [{ heading: "In progress", items: [prefix] }] });
  const exact = prefix + "a".repeat(8192 - overhead);
  const over = await file({ key: "byte-over", summary, sections: { inProgress: [exact + "a"] } });
  expect(over).toMatchObject({ ok: false, code: "report_too_large", retryable: false });
  for (const part of ["complete report", "8192 UTF-8 bytes", "actual length is 8193"]) expect(over.error).toContain(part);
  expect(readBridgeReportLog().reports).toEqual([]);
  expect(transport.callsOf("sendMessage")).toHaveLength(0);
  const accepted = await file({ key: "byte-corrected", summary, sections: { inProgress: [exact] } });
  expect(accepted.recorded).toBe(true);
  const complete = readBridgeReportLog().reports[0]!.complete!;
  expect(completeBytes(complete)).toBe(8192);
  expect(complete.sections[0]!.items).toEqual([exact]);
});

test("an older caller's long body line keeps its tail fact through the store, the voice admission and its speech", async () => {
  const legacyBody = `${"The first fact. ".repeat(20)}TAIL_FACT: deployment is waiting.`;
  const answer = await file({ key: "legacy-tail", class: "completed", correlatesDirective: "voice-fixture", summary: "Report.", body: legacyBody });
  expect(answer.recorded).toBe(true);
  const row = readBridgeReportLog().reports[0]!;
  expect(row.body).not.toContain("TAIL_FACT");
  expect(row.complete!.sections.flatMap((section) => section.items).join("\n")).toContain("TAIL_FACT: deployment is waiting.");
  const { CompanionStorage } = await import("@/lib/voiceCompanion/storage");
  const { CompanionAdmission } = await import("@/lib/voiceCompanion/admission");
  const { speechParts } = await import("@/lib/voiceCompanion/reportSpeech");
  const admission = new CompanionAdmission(new CompanionStorage(), { recipient: () => null, send: async () => ({ status: "failed", operationId: null }),
    reports: () => readBridgeReportLog().reports });
  const session = admission.create({ project: PROJECT, locale: "en", authority: "live-model" });
  // A report arriving after the call began is relayed with its tail.
  const later = await file({ key: "legacy-tail-later", class: "completed", summary: "Report.", body: legacyBody });
  expect(later.recorded).toBe(true);
  const relayed = admission.pollReports(session.id).find((row) => row.type === "orchestrator.report");
  expect(relayed && relayed.type === "orchestrator.report" ? relayed.text : "").toContain("TAIL_FACT: deployment is waiting.");
  const parts = speechParts("Report:", relayed && relayed.type === "orchestrator.report" ? relayed.text : "", "", 500);
  expect(parts.join("\n")).toContain("TAIL_FACT: deployment is waiting.");
});

test("an older caller's body is filed as in-progress items, with a warning to use summary and sections", async () => {
  const answer = await file({ key: "legacy-1", body: "deploy 1c41d361 passed\nprod answers 200" });
  expect(answer.recorded).toBe(true);
  expect(answer.warnings!.some((warning) => warning.startsWith("Use summary and sections"))).toBe(true);
  expect(readBridgeReportLog().reports[0]!.body).toContain("• deploy 1c41d361 passed\n• prod answers 200");
});

test("covers are stored as project-scoped ids, and coversOwed stores coversOwedAt equal to the row's time", async () => {
  await file({ key: "deploy:aaaaaaaa:succeeded", class: "completed", summary: "Deploy aaaaaaaa is on prod.", sections: { prod: ["deploy aaaaaaaa"] }, covers: ["lane:L1:completed"], coversOwed: true });
  const row = readBridgeReportLog().reports[0]!;
  expect(row.covers).toEqual([scopedReportId(PROJECT, "lane:L1:completed")]);
  expect(row.coversOwedAt).toBe(row.at);
});

test("two projects filing the same key get two rows: ids are scoped by project", async () => {
  const first = await file({ key: "digest:2026-09-25T15:30", summary: "Project A has one lane running." });
  const second = await file({ key: "digest:2026-09-25T15:30", summary: "Project B has one lane running." }, MANAGER, OTHER);
  expect(first.recorded).toBe(true);
  expect(second.recorded).toBe(true);
  expect(readBridgeReportLog().reports.map((report) => report.id)).toEqual([
    scopedReportId(PROJECT, "digest:2026-09-25T15:30"),
    scopedReportId(OTHER, "digest:2026-09-25T15:30"),
  ]);
  const again = await file({ key: "digest:2026-09-25T15:30", summary: "again" });
  expect(again.alreadyRecorded).toBe(true);
});

test("a seat whose conversation still carries the project's old key files under the canonical key, and a row filed under the old key is its replay", async () => {
  /* The folder had no origin when the seat was recorded, and the origin added
     later made the repository key; the alias joins the two. */
  const OLD = "repo-project-a-before-origin";
  expect(persistProjectAliases([{ source: OLD, target: PROJECT, displayName: "Project A" }])).toBe(true);
  const aliased = serviceAs(MANAGER, OLD, PROJECT);
  const answer = await aliased.callTool("bridge_report", {
    clientRequestId: "rep-aliased", class: "completed", key: "deploy:aaaaaaaa:succeeded",
    summary: "Deploy aaaaaaaa is on prod.", covers: ["lane:L1:completed"], coversOwed: true,
  }) as ReportAnswer;
  expect(answer.recorded).toBe(true);
  const row = readBridgeReportLog().reports[0]!;
  expect(row.project).toBe(PROJECT);
  expect(row.id).toBe(scopedReportId(PROJECT, "deploy:aaaaaaaa:succeeded"));
  expect(row.covers).toEqual([scopedReportId(PROJECT, "lane:L1:completed")]);
  expect(row.targetSeatConversationId).toBe(MANAGER.conversationId);

  /* Filed before the fold: the same key under the old project is already recorded. */
  appendBridgeReports([{ key: "digest:2026-09-25T15:30", class: "status", at: NOW.toISOString(), origin: MANAGER, project: OLD, targetSeatConversationId: null, body: "One lane running." }]);
  const replay = await aliased.callTool("bridge_report", { clientRequestId: "rep-aliased-2", key: "digest:2026-09-25T15:30", class: "status", summary: "One lane running." }) as ReportAnswer;
  expect(replay.alreadyRecorded).toBe(true);
  expect(readBridgeReportLog().reports).toHaveLength(2);
});

test("a report in another language than the interface warns; none while the interface language is unknown", async () => {
  locale = "uk";
  const english = await file({ key: "lang-1", summary: "Release 1.5.0 is on production and npm is still catching up with the new version." });
  expect(english.recorded).toBe(true);
  expect(english.warnings).toContain("This report reads as English; the operator's interface is Ukrainian. Write it in Ukrainian.");
  expect(readBridgeReportLog().reports[0]!.body).toContain(" · статус · ");

  const russian = await file({ key: "lang-2", summary: "Релиз 1.5.0 уже на проде, а npm ещё обновляет версию, это займёт несколько минут." });
  expect(russian.warnings).toContain("This report reads as Russian; the operator's interface is Ukrainian. Write it in Ukrainian.");

  locale = null;
  const unknown = await file({ key: "lang-3", summary: "Release 1.5.0 is on production and npm is still catching up with the new version." });
  expect(unknown.warnings!.some((warning) => warning.includes("reads as"))).toBe(false);
});

function task(id: string, status: BoardTask["status"], text: string): BoardTask {
  return { id, project: PROJECT, status, text, assignments: [], createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() } as unknown as BoardTask;
}

test("a deploy report lists the board's task changes since the previous successful deploy", async () => {
  tasks = [task("t1", "assigned", "Scroll on the large board is slow"), task("t2", "inbox", "First run leads with the orchestrator")];
  recordDeploySnapshot(PROJECT, { deploymentId: deploymentId("d0000001"), revision: "5064e5ec".padEnd(40, "0"), phase: "succeeded", terminal: true, updatedAt: "2026-09-25T16:20:00Z" }, tasks);
  tasks = [task("t1", "done", "Scroll on the large board is slow"), task("t2", "inbox", "First run leads with the orchestrator"), task("t3", "inbox", "Activity opens on the phone")];
  recordDeploySnapshot(PROJECT, { deploymentId: deploymentId("d0000002"), revision: "1c41d361".padEnd(40, "0"), phase: "succeeded", terminal: true, updatedAt: "2026-09-25T18:45:00Z" }, tasks);

  const answer = await file({ key: "deploy:1c41d361:succeeded", class: "completed", summary: "Release 1.5.0 is on prod.", sections: { prod: ["release 1.5.0"] }, coversOwed: true });
  expect(answer.recorded).toBe(true);
  const body = readBridgeReportLog().reports[0]!.body;
  expect(body.split("\n")[0]).toContain(" · deploy · ");
  expect(body).toContain("📋 Tasks since the previous deploy\n• Done: Scroll on the large board is slow\n• New: Activity opens on the phone");
});

test("a deploy with no snapshot shows no task section, and the answer says so", async () => {
  const answer = await file({ key: "deploy:99999999:succeeded", class: "completed", summary: "Deploy 99999999 is on prod.", sections: { prod: ["deploy 99999999"] } });
  expect(readBridgeReportLog().reports[0]!.body).not.toContain("📋");
  expect(answer.warnings!.some((warning) => warning.startsWith("No task changes are listed"))).toBe(true);
});

test("a report with nothing left after the scrub is refused, stores nothing and posts nothing", async () => {
  await connectTeamChat();
  setReportTelegram(PROJECT, { chat: "team-reports", name: "Delegatus" }, "operator");
  const answer = await file({ key: "deploy:aaaaaaaa:succeeded", class: "completed", sections: { prod: ["the build reads /srv/build/checkout/state and account-b"] } });
  expect(answer.ok).toBe(false);
  expect(answer.code).toBe("report_empty_after_scrub");
  expect(answer.retryable).toBe(false);
  expect(readBridgeReportLog().reports).toEqual([]);
  expect(transport.callsOf("sendMessage")).toHaveLength(0);
});

test("an item with private information is dropped from both copies with a warning naming only the class", async () => {
  await connectTeamChat();
  setReportTelegram(PROJECT, { chat: "team-reports", name: "Delegatus" }, "operator");
  transport.script("sendMessage", ok({ message_id: 70, date: 100 }));
  const answer = await file({ key: "digest-scrub", summary: "One lane running.", sections: { inProgress: ["the release lane", "the deploy failed because account-b spent its weekly limit"] } });
  expect(answer.recorded).toBe(true);
  expect(answer.warnings!.join(" ")).toContain("named an account name");
  expect(answer.warnings!.join(" ")).not.toContain("account-b");
  const row = readBridgeReportLog().reports[0]!;
  expect(row.body).not.toContain("account-b");
  expect(row.telegram!.html).not.toContain("account-b");
  expect(row.body).toContain("• the release lane");
});

test("a manager report posts once to the project's chat, silently and as HTML, the row's stored Telegram copy; a replay posts nothing", async () => {
  await connectTeamChat();
  setReportTelegram(PROJECT, { chat: "team-reports", name: "Delegatus" }, "operator");
  transport.script("sendMessage", ok({ message_id: 71, date: 100 }));
  const answer = await file({ key: "digest-post", summary: "One lane running, see #2166.", sections: { inProgress: ["part 3 of the first-run flow (#2166)"] } });
  expect(answer.recorded).toBe(true);
  const row = readBridgeReportLog().reports[0]!;
  expect(answer.destinations!.telegram).toEqual({ chat: "team-reports", state: "sent", messageIds: [71] });
  const sends = transport.callsOf("sendMessage");
  expect(sends).toHaveLength(1);
  expect(sends[0]!.params).toMatchObject({ chat_id: TEAM.id, parse_mode: "HTML", disable_notification: true });
  expect(sends[0]!.params.text).toBe(row.telegram!.html);
  expect(row.telegram!.html).toStartWith("🕒 <b>Delegatus · status</b> · ");
  expect(row.telegram!.html).toContain("<blockquote expandable>");
  expect(row.telegram!.html).not.toContain("<a ");

  const replay = await file({ key: "digest-post", summary: "different words" });
  expect(replay.alreadyRecorded).toBe(true);
  expect(transport.callsOf("sendMessage")).toHaveLength(1);
});

test("a report in the owner's own chat links its pull request and checked revision; a group report about the same task links nothing", async () => {
  const { destinationRelay } = await import("@/lib/externalRelay/ownerDestination.fixture");
  const { publicationHead, publicationPr, publicationTask } = await import("@/lib/externalRelay/ownerPublications.fixture");
  const { updateRelayStore } = await import("@/lib/externalRelay/store");
  const { savePipelines } = await import("@/lib/pipelines/store");
  const { saveTasks } = await import("@/lib/tasks/store");
  // The paired relay names the owner here; the bot itself does the posting.
  bot = newBot({ clones: undefined });
  await connectTeamChat();
  const relay = destinationRelay();
  const OWNER = { id: Number(relay.owner.id), type: "private", first_name: "Owner" };
  transport.script("getUpdates", ok([{ update_id: 3, message: { message_id: 1, date: 1, chat: OWNER as never, text: "hello" } }]));
  await bot.pollOnce(new AbortController().signal);
  bot.setChat(relay.owner.id, "owner-chat", true);
  updateRelayStore(store => ({ ...store, relays: [relay] }));
  const { lane, task } = publicationTask();
  lane.project = task.project = PROJECT;
  saveTasks([task]);
  savePipelines([lane]);

  const post = async (chat: string, key: string, name: string) => {
    setReportTelegram(PROJECT, { chat, name }, "operator");
    transport.script("sendMessage", ok({ message_id: 71, date: 100 }));
    await file({ key: `${key}:${lane.id}`, class: "question", summary: "Keep the compact labels?" });
    return String(transport.callsOf("sendMessage").at(-1)!.params.text);
  };
  const priv = await post("owner-chat", "private", "Delegatus");
  expect([...priv.matchAll(/<a href="([^"]+)">/g)].map(match => match[1])).toEqual([publicationPr.url, `${publicationPr.url}/commits/${publicationHead}`]);
  const group = await post("team-reports", "group", "Delegatus");
  expect(transport.callsOf("sendMessage").at(-1)!.params.chat_id).toBe(TEAM.id);
  for (const secret of ["<a ", "http", lane.id, task.id, publicationHead]) expect(group).not.toContain(secret);
  // The bridge copy that other readers see stays free of the link too.
  expect(readBridgeReportLog().reports.every(row => !row.body.includes("http"))).toBe(true);
});

test("a manager report carries its topic into message_thread_id and does not retry into a changed topic", async () => {
  await connectTeamChat();
  setReportTelegram(PROJECT, { chat: "team-reports", name: "Delegatus", topicId: 51865 }, "operator");
  transport.script("sendMessage", refused(429, "Too Many Requests", { retryAfterSeconds: 3 }));
  await file({ key: "topic-retry", summary: "One lane running." });
  expect(transport.callsOf("sendMessage")[0]!.params).toMatchObject({ chat_id: TEAM.id, message_thread_id: 51865 });
  expect(readBridgeReportLog().reports[0]!.telegram).toMatchObject({ topicId: 51865, state: "failed" });
  setReportTelegram(PROJECT, { chat: "team-reports", name: "Delegatus", topicId: 99 }, "operator");
  await file({ key: "topic-retry", summary: "One lane running." });
  expect(transport.callsOf("sendMessage")).toHaveLength(1);
});

test("a rate-limited post is re-sent on replay byte for byte, under a new request id, whatever the replay says", async () => {
  await connectTeamChat();
  setReportTelegram(PROJECT, { chat: "team-reports", name: "Delegatus" }, "operator");
  transport.script("sendMessage", refused(429, "Too Many Requests", { retryAfterSeconds: 3 }));
  const first = await file({ key: "digest-retry", summary: "One lane running.", sections: { inProgress: ["the release lane"] } });
  expect(first.recorded).toBe(true);
  expect(first.destinations!.telegram).toMatchObject({ state: "failed", code: "rate_limited", retryable: true });
  const stored = readBridgeReportLog().reports[0]!.telegram!.html;

  transport.script("sendMessage", ok({ message_id: 72, date: 101 }));
  const replay = await file({ key: "digest-retry", summary: "A completely different summary.", sections: { queued: ["something else entirely"] } });
  expect(replay.alreadyRecorded).toBe(true);
  expect(replay.destinations!.telegram).toEqual({ chat: "team-reports", state: "sent", messageIds: [72] });
  const sends = transport.callsOf("sendMessage");
  expect(sends).toHaveLength(2);
  expect(sends[1]!.params.text).toBe(stored);
  expect(readBridgeReportLog().reports[0]!.telegram).toMatchObject({ state: "sent", attempts: 2, html: stored });
});

test("clone rate-limit wait reaches the bridge caller and stored failed copy", async () => {
  await connectTeamChat();
  setReportTelegram(PROJECT, { chat: "team-reports", name: "Delegatus" }, "operator");
  bot.send = async () => { throw new TelegramBotError("rate_limited", "Celestia is rate-limiting sends; retry after 7 s", { retryAfterSeconds: 7 }); };
  const first = await file({ key: "clone-rate-limit", summary: "One lane running." });
  expect(first.destinations?.telegram).toMatchObject({ state: "failed", code: "rate_limited", retryable: true,
    message: "Celestia is rate-limiting sends; retry after 7 s" });
  expect(readBridgeReportLog().reports[0]!.telegram).toMatchObject({ state: "failed", code: "rate_limited",
    message: "Celestia is rate-limiting sends; retry after 7 s" });
  const replay = await file({ key: "clone-rate-limit", summary: "Changed replay" });
  expect(replay.destinations?.telegram?.message).toBe("Celestia is rate-limiting sends; retry after 7 s");
  expect(transport.callsOf("sendMessage")).toHaveLength(0);
});

test("a failed post is not re-sent on replay once the project chose the log only", async () => {
  await connectTeamChat();
  setReportTelegram(PROJECT, { chat: "team-reports", name: "Delegatus" }, "operator");
  transport.script("sendMessage", refused(429, "Too Many Requests", { retryAfterSeconds: 3 }));
  const first = await file({ key: "leak-log-only", summary: "One lane running." });
  expect(first.destinations!.telegram).toMatchObject({ state: "failed", code: "rate_limited", retryable: true });

  setReportTelegram(PROJECT, null, "operator");
  transport.script("sendMessage", ok({ message_id: 74, date: 103 }));
  const replay = await file({ key: "leak-log-only", summary: "One lane running." });
  expect(replay.alreadyRecorded).toBe(true);
  expect(replay.destinations!.telegram).toMatchObject({ chat: "team-reports", state: "failed", code: "rate_limited" });
  expect(transport.callsOf("sendMessage")).toHaveLength(1);
  expect(readBridgeReportLog().reports[0]!.telegram).toMatchObject({ state: "failed", attempts: 1 });
});

/* A row written while the removed fallback chat stood in for a choice carries
   that chat for a project that never chose. */
test("a failed post of a project that never chose is not re-sent on replay", async () => {
  await connectTeamChat();
  setReportTelegram(PROJECT, { chat: "team-reports", name: "Delegatus" }, "operator");
  transport.script("sendMessage", refused(429, "Too Many Requests", { retryAfterSeconds: 3 }));
  const first = await file({ key: "leak-never-chose", summary: "One lane running." });
  expect(first.destinations!.telegram).toMatchObject({ state: "failed", code: "rate_limited", retryable: true });

  fs.rmSync(path.join(process.env.LLV_STATE_DIR!, "project-settings.json"), { force: true });
  resetProjectSettingsForTests();
  transport.script("sendMessage", ok({ message_id: 75, date: 104 }));
  const replay = await file({ key: "leak-never-chose", summary: "One lane running." });
  expect(replay.alreadyRecorded).toBe(true);
  expect(replay.destinations!.telegram).toMatchObject({ chat: "team-reports", state: "failed", code: "rate_limited" });
  expect(transport.callsOf("sendMessage")).toHaveLength(1);
});

test("a failed post is not re-sent to a chat the project chose after it", async () => {
  await connectTeamChat();
  await allowLoungeChat();
  setReportTelegram(PROJECT, { chat: "team-reports", name: "Delegatus" }, "operator");
  transport.script("sendMessage", refused(429, "Too Many Requests", { retryAfterSeconds: 3 }));
  await file({ key: "leak-new-chat", summary: "One lane running." });

  setReportTelegram(PROJECT, { chat: "design-lounge", name: "Delegatus" }, "operator");
  transport.script("sendMessage", ok({ message_id: 76, date: 105 }));
  const replay = await file({ key: "leak-new-chat", summary: "One lane running." });
  expect(replay.destinations!.telegram).toMatchObject({ chat: "team-reports", state: "failed" });
  expect(transport.callsOf("sendMessage")).toHaveLength(1);
});

test("a worker replaying the manager's key after a failed send re-sends nothing", async () => {
  await connectTeamChat();
  setReportTelegram(PROJECT, { chat: "team-reports", name: "Delegatus" }, "operator");
  transport.script("sendMessage", refused(429, "Too Many Requests", { retryAfterSeconds: 3 }));
  const first = await file({ key: "digest-worker-replay", summary: "One lane running." });
  expect(first.destinations!.telegram).toMatchObject({ state: "failed", code: "rate_limited", retryable: true });

  transport.script("sendMessage", ok({ message_id: 73, date: 102 }));
  const replay = await file({ key: "digest-worker-replay", summary: "One lane running." }, WORKER);
  expect(replay.alreadyRecorded).toBe(true);
  expect(replay.destinations!.telegram).toMatchObject({ state: "failed", code: "rate_limited" });
  expect(transport.callsOf("sendMessage")).toHaveLength(1);
  expect(readBridgeReportLog().reports[0]!.telegram).toMatchObject({ state: "failed", attempts: 1 });
});

test("a send that may already be posted is never re-sent", async () => {
  await connectTeamChat();
  setReportTelegram(PROJECT, { chat: "team-reports", name: "Delegatus" }, "operator");
  transport.script("sendMessage", unreachable("timed_out"));
  const first = await file({ key: "digest-uncertain", summary: "One lane running." });
  expect(first.destinations!.telegram).toMatchObject({ state: "uncertain", code: "send_uncertain", retryable: false });
  await file({ key: "digest-uncertain", summary: "One lane running." });
  expect(transport.callsOf("sendMessage")).toHaveLength(1);
});

test("an agent's report, a project that chose the log only and a project with reports off post nothing", async () => {
  await connectTeamChat();
  setReportTelegram(PROJECT, { chat: "team-reports", name: "Delegatus" }, "operator");
  setReportTelegram(OTHER, null, "operator");
  const agent = await file({ key: "agent-1", summary: "stage settled" }, WORKER);
  expect(agent.recorded).toBe(true);
  expect(readBridgeReportLog().reports[0]!.body).toBe("[builder conversation_builder — not the manager] stage settled");

  const noChat = await file({ key: "other-1", summary: "Project B has one lane running." }, MANAGER, OTHER);
  expect(noChat.recorded).toBe(true);
  expect(noChat.destinations!.telegram).toBeUndefined();

  setBridgeReports(PROJECT, false, "operator");
  const off = await file({ key: "off-1", summary: "One lane running." });
  expect(off.recorded).toBe(false);
  expect(transport.callsOf("sendMessage")).toHaveLength(0);
});

/* Only a project the operator marked reports to Telegram. The bot's one chat
   agents may post in is not a choice for a project that never chose: a
   private project's report must not reach a public group by default. */
test("a project that never chose posts nothing to Telegram, even with exactly one allowed chat", async () => {
  await connectTeamChat();
  transport.script("sendMessage", ok({ message_id: 81, date: 110 }));
  const answer = await file({ key: "never-1", summary: "One lane running.", sections: { inProgress: ["the release lane"] } });
  expect(answer.recorded).toBe(true);
  expect(answer.destinations).toEqual({ bridge: { seq: answer.seq! } });
  expect(transport.callsOf("sendMessage")).toHaveLength(0);
  expect(readBridgeReportLog().reports[0]!.telegram).toBeUndefined();
});

test("a project the operator marked posts to its chat under the name it was given", async () => {
  await connectTeamChat();
  setReportTelegram(PROJECT, { chat: "team-reports", name: "Atlas" }, "operator");
  transport.script("sendMessage", ok({ message_id: 82, date: 111 }));
  const answer = await file({ key: "marked-1", summary: "One lane running." });
  expect(answer.destinations!.telegram).toEqual({ chat: "team-reports", state: "sent", messageIds: [82] });
  const sends = transport.callsOf("sendMessage");
  expect(sends).toHaveLength(1);
  expect(sends[0]!.params).toMatchObject({ chat_id: TEAM.id, parse_mode: "HTML", disable_notification: true });
  expect(String(sends[0]!.params.text)).toStartWith("🕒 <b>Atlas · status</b> · ");
});

test("a project that chose the log only posts nothing, even with one allowed chat", async () => {
  await connectTeamChat();
  setReportTelegram(PROJECT, null, "operator");
  const answer = await file({ key: "log-only-1", summary: "Two lanes running." });
  expect(answer.recorded).toBe(true);
  expect(answer.destinations).toEqual({ bridge: { seq: answer.seq! } });
  expect(transport.callsOf("sendMessage")).toHaveLength(0);
  expect(readBridgeReportLog().reports[0]!.telegram).toBeUndefined();
});

/* A project keyed by its identity hash with no GitHub repository and no
   display name: nothing in either copy of the report names it by that key. */
for (const language of ["uk", "en"] as const) {
  for (const reportClass of ["question", "status"] as const) {
    test(`opaque log-only ${reportClass} reports and replays use the ${language} unnamed label`, async () => {
      locale = language;
      const project = `dir-${"a".repeat(32)}`;
      setBridgeReports(project, true, "operator");
      setReportTelegram(project, null, "operator");
      const service = serviceAs(MANAGER, project);
      const args = {
        clientRequestId: `opaque-${language}-${reportClass}`,
        key: `opaque-${language}-${reportClass}`,
        class: reportClass,
        summary: language === "uk" ? "Потрібне рішення оператора." : "Operator decision required.",
      };
      const answer = await service.callTool("bridge_report", args) as ReportAnswer;
      expect(answer.recorded).toBe(true);
      expect(answer.destinations).toEqual({ bridge: { seq: answer.seq! } });
      const rows = readBridgeReportLog().reports;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.body.split("\n")[0]).toContain(language === "uk" ? "Проєкт без назви" : "Unnamed project");
      expect(rows[0]!.body).not.toContain(project);
      expect(rows[0]!.telegram).toBeUndefined();
      const replay = await service.callTool("bridge_report", args) as ReportAnswer;
      expect(replay).toMatchObject({ recorded: true, replayed: true, seq: answer.seq });
      const keyReplay = await service.callTool("bridge_report", { ...args, clientRequestId: `${args.clientRequestId}-again` }) as ReportAnswer;
      expect(keyReplay).toMatchObject({ recorded: false, alreadyRecorded: true, seq: answer.seq });
      expect(readBridgeReportLog().reports).toHaveLength(1);
      expect(transport.callsOf("sendMessage")).toHaveLength(0);
    });
  }
}

test("a report header never prints an internal dir- or repo- key", async () => {
  await connectTeamChat();
  for (const [index, project] of ["dir-0123456789abcdef0123", "repo-fedcba9876543210fedc"].entries()) {
    const logOnly = await file({ key: `opaque-${index}`, summary: "One lane running." }, MANAGER, project);
    expect(logOnly.recorded).toBe(true);
    const row = readBridgeReportLog().reports.find((entry) => entry.seq === logOnly.seq)!;
    expect(row.body).not.toMatch(/\b(?:dir|repo)-[0-9a-f]{16,}/);
    expect(row.body.split("\n")[0]).toContain("Unnamed project");

    setReportTelegram(project, { chat: "team-reports", name: "Orbit" }, "operator");
    transport.script("sendMessage", ok({ message_id: 90 + index, date: 120 + index }));
    const posted = await file({ key: `opaque-posted-${index}`, summary: "Two lanes running." }, MANAGER, project);
    expect(posted.destinations!.telegram).toMatchObject({ chat: "team-reports", state: "sent" });
  }
  const sends = transport.callsOf("sendMessage");
  expect(sends).toHaveLength(2);
  for (const send of sends) {
    expect(String(send.params.text)).toStartWith("🕒 <b>Orbit · status</b> · ");
    expect(String(send.params.text)).not.toMatch(/\b(?:dir|repo)-[0-9a-f]{16,}/);
  }
});

test("a chat the operator chose stays the destination once agents may no longer post there, and a project that never chose still posts nothing", async () => {
  await connectTeamChat();
  await allowLoungeChat();
  setReportTelegram(PROJECT, { chat: "design-lounge", name: "Atlas" }, "operator");
  transport.script("sendMessage", ok({ message_id: 82, date: 111 }));
  const answer = await file({ key: "chosen-1", summary: "One lane running." });
  expect(answer.destinations!.telegram).toEqual({ chat: "design-lounge", state: "sent", messageIds: [82] });
  const sends = transport.callsOf("sendMessage");
  expect(sends).toHaveLength(1);
  expect(sends[0]!.params.chat_id).toBe(LOUNGE.id);

  /* The lounge is switched off, so the team chat is the only one agents may
     post in: the project that chose the lounge is refused there, and the one
     that never chose goes nowhere. */
  bot.setChat(String(LOUNGE.id), "design-lounge", false);
  const other = await file({ key: "chosen-other", summary: "Project B has one lane running." }, MANAGER, OTHER);
  expect(other.destinations!.telegram).toBeUndefined();
  const refused = await file({ key: "chosen-2", summary: "Two lanes running." });
  expect(refused.destinations!.telegram).toMatchObject({ chat: "design-lounge", state: "failed", code: "chat_not_allowed" });
  expect(transport.callsOf("sendMessage")).toHaveLength(1);
});

/** Exercise the Bot API envelope, bot service, Viewer error response and MCP
 * dispatch together. The only HTTP listener is this private Viewer stub. */
async function withWireBot(run: (sends: Record<string, unknown>[], reject: (status: number | null, description?: string) => void) => Promise<void>) {
  const sends: Record<string, unknown>[] = [];
  let refusal: { status: number; description: string } | null = null;
  wireTransport = createBotApiTransport(fakeBotToken(), async (url, init) => {
    const method = url.slice(url.lastIndexOf("/") + 1);
    const params = JSON.parse(String(init.body));
    if (method !== "sendMessage") {
      const result = await transport.call(method, params, { signal: init.signal ?? undefined });
      if (!result.ok) return Response.json({ ok: false, error_code: result.status, description: result.description }, { status: result.status ?? 503 });
      return Response.json({ ok: true, result: result.result });
    }
    sends.push(params);
    if (refusal) return Response.json({ ok: false, error_code: refusal.status, description: refusal.description }, { status: refusal.status });
    // Only the report renderer's supported HTML is accepted; check nesting
    // before decoding so escaped user text cannot become markup.
    const stack: string[] = [];
    let invalid = false;
    const plain = String(params.text).replace(/<[^>]*>/g, (tag) => {
      if (tag === "<b>") stack.push("b");
      else if (tag === "<blockquote expandable>") stack.push("blockquote");
      else if (tag === "</b>" || tag === "</blockquote>") invalid ||= stack.pop() !== tag.slice(2, -1);
      else invalid = true;
      return "";
    });
    invalid ||= stack.length > 0 || /[<>]|&(?!(?:amp|lt|gt|quot);)/.test(plain);
    const decoded = decodeHTML(plain);
    if (invalid || decoded.length > 4096) return Response.json({ ok: false, error_code: 400, description: invalid ? "Bad Request: can't parse entities" : "Bad Request: message is too long" }, { status: 400 });
    return Response.json({ ok: true, result: { message_id: sends.length, date: 100, chat: TEAM, text: decoded } });
  });
  bot = newBot();
  const oldUrl = process.env.LLV_VIEWER_CONTROL_URL;
  const viewer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    try {
      const body = await req.json();
      return Response.json(await bot.send({ ...body, conversationId: MANAGER.conversationId }));
    } catch (error) { return telegramBotFailure(error); }
  } });
  process.env.LLV_VIEWER_CONTROL_URL = `http://127.0.0.1:${viewer.port}`;
  wireControl = true;
  try {
    await connectTeamChat();
    setReportTelegram(PROJECT, { chat: "team-reports", name: "Delegatus" }, "operator");
    await run(sends, (status, description) => { refusal = status === null ? null : { status, description: description! }; });
  } finally {
    await bot.stopPoller();
    await viewer.stop(true);
    wireTransport = null;
    wireControl = false;
    if (oldUrl === undefined) delete process.env.LLV_VIEWER_CONTROL_URL;
    else process.env.LLV_VIEWER_CONTROL_URL = oldUrl;
  }
}

for (const language of ["en", "uk"] as const) {
  for (const count of [2, 3]) {
    for (const fill of ["w", "&", "<", "😀"]) {
      test(`Bot API delivers ${count} decisions with maximum sections and lengths (${language}, ${fill})`, async () => {
        locale = language;
        await withWireBot(async (sends) => {
          setReportTelegram(PROJECT, { chat: "team-reports", name: "Report ".padEnd(60, "r") }, "operator");
          const item = (prefix: string) => (prefix + fill.repeat(Math.floor((200 - prefix.length) / fill.length))).padEnd(200, "w");
          const decisions = Array.from({ length: count }, (_, i) => item(`Decision ${i + 1}: `));
          // Keep the complete report within its separate 8 KiB relay bound.
          const other = (prefix: string) => fill === "😀" ? prefix.padEnd(200, "w") : item(prefix);
          const sections = { prod: Array(6).fill(other("Prod: ")), merged: Array(6).fill(other("Merged: ")), inProgress: Array(6).fill(other("Progress: ")), queued: Array(4).fill(other("Next: ")), decision: decisions };
          const answer = await file({ key: "maximum-report", summary: fill.repeat(120).slice(0, 120), sections });
          expect(answer.destinations?.telegram).toMatchObject({ state: "sent" });
          expect(sends).toHaveLength(1);
          expect(sends[0]).toMatchObject({ parse_mode: "HTML", disable_notification: true });
          const html = String(sends[0]!.text);
          const decoded = decodeHTML(html.replace(/<[^>]*>/g, ""));
          for (const decision of decisions) expect(decoded).toContain(decision);
          expect(decoded.length).toBeLessThanOrEqual(4096);
          expect(html).toContain("<blockquote expandable>");
          const row = readBridgeReportLog().reports[0]!;
          const items = row.body.split("\n").filter((line) => line.startsWith("• "));
          for (const line of items) expect(decoded).toContain(line);
          expect(await file({ key: "maximum-report", summary: "Replay" })).toMatchObject({ alreadyRecorded: true });
          expect(sends).toHaveLength(1);
        });
      });
    }
  }
}

test("Bot API 400 description survives storage and both replays with tokens and identities scrubbed", async () => {
  await withWireBot(async (sends, reject) => {
    const userId = String(TEAM.id).slice(1);
    const handle = "@" + ["fixture", "person"].join("_");
    const token = fakeBotToken();
    reject(400, `Bad Request: can't parse entities at byte offset 73; chat_id=${TEAM.id}; user_id=${userId}; ${handle}; ${token}; ${token.split(":")[1]}`);
    const args = { clientRequestId: "wire-error", key: "wire-error", class: "question", summary: "Two questions", sections: { decision: ["First question?", "Second question?"] } };
    const service = serviceAs(MANAGER);
    const first = await service.callTool("bridge_report", args) as ReportAnswer;
    expect(first.destinations?.telegram).toMatchObject({ state: "failed", code: "format_invalid", retryable: false });
    expect(first.destinations?.telegram?.message).toContain("Bad Request: can't parse entities at byte offset 73");
    const serialized = JSON.stringify(first) + persistedBridgeReportRowsText();
    for (const privateValue of [String(TEAM.id), userId, handle, token, token.split(":")[1]!]) expect(serialized).not.toContain(privateValue);
    expect(await service.callTool("bridge_report", args)).toMatchObject({ replayed: true, destinations: first.destinations });
    resetBridgeCollectionsForTests();
    const replay = await file({ key: "wire-error", summary: "Replay" });
    expect(replay.destinations?.telegram).toEqual(first.destinations?.telegram);
    expect(readBridgeReportLog().reports[0]!.telegram).toMatchObject({ message: first.destinations!.telegram!.message });
    expect(sends).toHaveLength(1);
  });
});

for (const quoteValue of [false, true]) {
  test(`Bot API quoted short identities stay private through storage and both replays (string values: ${quoteValue})`, async () => {
    await withWireBot(async (sends, reject) => {
      const chatId = -(7 * 13);
      const identities = JSON.stringify({ chat_id: quoteValue ? String(chatId) : chatId });
      const cause = "Bad Request: can't parse entities at byte offset 73";
      reject(400, `${cause}; ${identities}`);
      const args = { clientRequestId: "quoted-error", key: "quoted-error", class: "question", summary: "Two questions", sections: { decision: ["First question?", "Second question?"] } };
      const service = serviceAs(MANAGER);
      const first = await service.callTool("bridge_report", args) as ReportAnswer;
      const cached = await service.callTool("bridge_report", args) as ReportAnswer;
      expect(cached.replayed).toBe(true);
      resetBridgeCollectionsForTests();
      const replay = await file({ key: args.key, summary: "Replay" });
      expect(replay.alreadyRecorded).toBe(true);
      for (const answer of [first, cached, replay]) {
        expect(answer.destinations?.telegram).toMatchObject({ state: "failed", code: "format_invalid", retryable: false });
        expect(answer.destinations?.telegram?.message).toContain(cause);
        expect(answer.destinations?.telegram).toEqual(first.destinations?.telegram);
      }
      const stored = readBridgeReportLog().reports[0]!.telegram!;
      expect(stored.message).toBe(first.destinations!.telegram!.message);
      for (const text of [JSON.stringify(first), JSON.stringify(cached), JSON.stringify(replay), JSON.stringify(stored), persistedBridgeReportRowsText()]) {
        expect(text).not.toContain(String(chatId));
      }
      expect(sends).toHaveLength(1);
    });
  });
}

test("a maximum chat title preserves the bounded Bot API 403 cause through storage and both replays", async () => {
  await withWireBot(async (sends, reject) => {
    const title = "😀".repeat(128);
    transport.script("getUpdates", ok([
      { update_id: 2, my_chat_member: { chat: { ...TEAM, title }, date: 2, new_chat_member: { status: "administrator" } } },
    ]));
    await bot.pollOnce(new AbortController().signal);
    expect(bot.listChats().chats.find((chat) => chat.chat === "team-reports")?.title).toBe(title);
    const cause = "Forbidden: bot was kicked from the supergroup chat";
    reject(403, cause);
    const args = { clientRequestId: "long-title-error", key: "long-title-error", class: "status", summary: "Report" };
    const service = serviceAs(MANAGER);
    const first = await service.callTool("bridge_report", args) as ReportAnswer;
    const cached = await service.callTool("bridge_report", args) as ReportAnswer;
    expect(cached.replayed).toBe(true);
    resetBridgeCollectionsForTests();
    const replay = await file({ key: args.key, summary: "Replay" });
    expect(replay.alreadyRecorded).toBe(true);
    for (const answer of [first, cached, replay]) {
      expect(answer.destinations?.telegram).toMatchObject({ state: "failed", code: "forbidden", retryable: false });
      expect(answer.destinations?.telegram?.message).toContain(cause);
      expect(answer.destinations!.telegram!.message!.length).toBeLessThanOrEqual(300);
      expect(answer.destinations?.telegram).toEqual(first.destinations?.telegram);
    }
    expect(readBridgeReportLog().reports[0]!.telegram!.message).toBe(first.destinations!.telegram!.message);
    expect(persistedBridgeReportRowsText()).toContain(cause);
    expect(sends).toHaveLength(1);
  });
});

test("retryable Bot API failures keep the latest cause and a successful replay clears it", async () => {
  await withWireBot(async (sends, reject) => {
    reject(500, "Internal Server Error: temporary send failure");
    const args = { key: "wire-retry", summary: "Two questions", sections: { decision: ["First question?", "Second question?"] } };
    const first = await file(args);
    expect(first.destinations?.telegram?.message).toContain("Internal Server Error: temporary send failure");
    expect(first.destinations?.telegram).toMatchObject({ state: "failed", code: "telegram_failed", retryable: true });
    reject(500, "Internal Server Error: retry refused");
    const retry = await file({ ...args, summary: "Ignored on replay" });
    expect(retry.destinations?.telegram?.message).toContain("Internal Server Error: retry refused");
    expect(sends).toHaveLength(2);
    expect(sends[1]!.text).toBe(sends[0]!.text);
    reject(null);
    const sent = await file(args);
    expect(sent.destinations?.telegram).toMatchObject({ state: "sent" });
    expect(sent.destinations?.telegram).not.toHaveProperty("message");
    resetBridgeCollectionsForTests();
    expect(readBridgeReportLog().reports[0]!.telegram).not.toHaveProperty("message");
    expect(sends).toHaveLength(3);
    expect(sends[2]!.text).toBe(sends[0]!.text);
  });
});

for (const [status, description, code] of [
  [400, "Bad Request: message is too long", "bad_request"],
  [401, "Unauthorized: token revoked", "token_rejected"],
  [403, "Forbidden: bot was kicked", "forbidden"],
  [429, "Too Many Requests: retry later", "rate_limited"],
] as const) {
  test(`Bot API ${status} exposes its reason in the report destination`, async () => {
    await withWireBot(async (_sends, reject) => {
      reject(status, description);
      const answer = await file({ key: "wire-refused", summary: "Report" });
      expect(answer.destinations?.telegram).toMatchObject({ state: "failed", code });
      expect(answer.destinations?.telegram?.message).toContain(description);
    });
  });
}


test("a maximum deploy report delivers its task section beside three decisions", async () => {
  await withWireBot(async (sends) => {
    const title = "Task ".padEnd(90, "w");
    tasks = Array.from({ length: 24 }, (_, i) => task(`t${i}`, "inbox", `${i} ${title}`));
    recordDeploySnapshot(PROJECT, { deploymentId: deploymentId("d0000001"), revision: "a".repeat(40), phase: "succeeded", terminal: true, updatedAt: "2026-09-25T16:20:00Z" }, tasks);
    tasks = tasks.map((value, i) => ({ ...value, status: (["done", "blocked", "assigned"] as const)[i % 3]! }));
    tasks.push(...Array.from({ length: 8 }, (_, i) => task(`new${i}`, "inbox", title)));
    recordDeploySnapshot(PROJECT, { deploymentId: deploymentId("d0000002"), revision: "b".repeat(40), phase: "succeeded", terminal: true, updatedAt: NOW.toISOString() }, tasks);
    const decisions = Array.from({ length: 3 }, (_, i) => `Decision ${i}: `.padEnd(200, "&"));
    const answer = await file({ key: "deploy:bbbbbbbb:succeeded", class: "completed", summary: "Release ".padEnd(120, "w"), sections: { prod: Array(6).fill("Prod".padEnd(200, "w")), merged: Array(6).fill("Merged".padEnd(200, "w")), inProgress: Array(6).fill("Progress".padEnd(200, "w")), queued: Array(4).fill("Next".padEnd(200, "w")), decision: decisions } });
    expect(answer.destinations?.telegram).toMatchObject({ state: "sent" });
    const decoded = decodeHTML(String(sends[0]!.text).replace(/<[^>]*>/g, ""));
    expect(decoded).toContain("Tasks since the previous deploy");
    for (const decision of decisions) expect(decoded).toContain(decision);
    for (const line of readBridgeReportLog().reports[0]!.body.split("\n").filter((line) => line.startsWith("• "))) expect(decoded).toContain(line);
  });
});

test("MCP callers cannot attach server-derived card links to a report", async () => {
  const answer = await file({ key: "server-derived-cards", summary: "Checked the current work.", cards: ["foreign-card"] });
  expect(answer.ok).toBe(true);
  expect(readBridgeReportLog().reports.at(-1)?.cards).toBeUndefined();
});

test("a bridge report retains every bot refusal through HTTP, MCP, storage and replay", async () => {
  await withWireBot(async (sends, reject) => {
    sendingTransport = new FakeBotTransport();
    sendingTransport.handlers.getMe = () => ok({id:5151515,is_bot:true,first_name:"Second bot",username:"second_fixture_bot"});
    sendingTransport.handlers.getChatMember = () => ok({status:"administrator"});
    await bot.addBot(fakeBotToken("5151515"));
    reject(403,"bot was kicked from the supergroup chat");
    sendingTransport.script("sendMessage",refused(400,"not enough rights to send text messages"));
    const answer = await file({key:"multi-bot-refusals",summary:"Two reports remain available in Delegatus."});
    expect(answer.destinations?.telegram).toMatchObject({state:"failed",code:"forbidden",refusals:[{bot:"report_test_bot",code:"forbidden"},{bot:"second_fixture_bot",code:"not_enough_rights"}]});
    const saved = readBridgeReportLog().reports.at(-1)!.telegram;
    expect(saved?.refusals).toHaveLength(2);
    expect(saved?.state).toBe("failed");
    await file({key:"multi-bot-refusals",summary:"Unchanged logical report."});
    expect(sends).toHaveLength(1);
    expect(sendingTransport.callsOf("sendMessage")).toHaveLength(1);
  });
});
