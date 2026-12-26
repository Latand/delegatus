import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dismissAttention } from "@/lib/attention/dismissals";
import { appendBridgeReports, recordBridgeReportTelegram } from "@/lib/bridge/store";
import { statePath } from "@/lib/configDir";
import { savePipelines } from "@/lib/pipelines/store";
import { insertSeatRound, loadSeatRounds, SEAT_DECISIONS_COLLECTION } from "@/lib/prototypeReview/seatRounds";
import { saveTasks } from "@/lib/tasks/store";
import { SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import { outboundState } from "@/lib/telegram/bot/outbound";
import { cloneRouteId } from "./cloneDirectory";
import { contextRequest } from "./request.fixture";
import { MAX_OWNER_PUBLICATION_BYTES, resolveOwnerPublications } from "./ownerPublications";
import { openPublicationBot, ownerDecisionAt, publicationAt, publicationHead, publicationPr,
  publicationTask, rememberPublication, seedPublicationTask } from "./ownerPublications.fixture";
import type { OwnerInstruction } from "./profile";
import type { ExternalRelayRequest } from "./protocol";
import { recordPublishedRelayReference } from "./publishedReferences";
import type { PairedRelay } from "./store";

const relay: PairedRelay = {
  id: "fixture-relay", origin: "https://relay.example", api_base: "https://relay.example/api", name: "Fixture", description: "",
  credential: "fixture", owner: { namespace: "telegram", id: "41", display_name: "Owner", handle: null },
  pairedAt: publicationAt, paused: false, limits: {max_response_bytes: 1048576, max_wait_s: 25, max_answer_chars: 4000},
  targets: [{ id: contextRequest.target_id, name: "Relay", enabled: true, answered_by: "install", fallback: "service", engine: "codex",
    ownerTier: true, model: "auto", effort: "low", project: "project-a", concurrency: 1, hardCapMinutes: 3 }],
};
const owner: OwnerInstruction = { text: "Use the first option.", requestText: null, messageId: "owner",
  entry: { id: "owner-entry", tier: "owner", kind: "paired-owner", label: "Owner", project: "project-a" } };
type Message = ExternalRelayRequest["input"]["conversation"][number];
const assistant = (id: string, reply_to: string | null, text = "Orchard labels"): Message => ({
  id, reply_to, text, sent_at: publicationAt, author: { key: "assistant", name: "Assistant", self: true },
});
function request(parent: string | null, ...messages: Message[]): ExternalRelayRequest {
  return { ...contextRequest, chat: { key: "fixture_private_chat", type: "private" }, input: {
    ...contextRequest.input, tools: [], documents: [], requester: { ...contextRequest.input.requester, key: "owner", is_owner: true },
    respond_to: owner.messageId, conversation: [...messages,
      { id: owner.messageId, reply_to: parent, text: owner.text, sent_at: ownerDecisionAt, author: { key: "owner", name: "Owner", self: false } }],
  } };
}

let root: string;
let before: string | undefined;
beforeEach(() => {
  before = process.env.LLV_STATE_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-publications-"));
  process.env.LLV_STATE_DIR = path.join(root, "state");
  openPublicationBot().close();
});
afterEach(() => {
  if (before === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = before;
  fs.rmSync(root, { recursive: true, force: true });
});

test("a missing reply ancestor resolves the resent form and its delivery lane by confirmed keys", async () => {
  const { round, task, lane } = seedPublicationTask();
  await rememberPublication(relay, "form", 21, `review:${round.id}:resend:copy`);
  const records = await resolveOwnerPublications(request("answer", assistant("answer", "form")), owner, relay);
  expect(records).toEqual([{ message_id: "form", relation: "reply_chain", kind: "decision_form",
    project: { key: task.project, name: "project-b" }, task_id: task.id, review_id: round.id, state: "open",
    source_seat: null, pipeline_id: lane.id, pr: publicationPr, link: null, checked_revision: publicationHead }]);
});

test("text, one-sided receipts, different routing and stale publications grant no record", async () => {
  const { round } = seedPublicationTask();
  const key = `review:${round.id}`;
  const wrong = { relayId: "different-relay", apiBase: relay.api_base, targetId: relay.targets[0]!.id, ownerId: relay.owner.id };
  await rememberPublication(relay, "wrong-route", 21, key, { target: wrong });
  await rememberPublication(relay, "stale", 22, key, { date: Date.parse(publicationAt) / 1000 - 31 * 86400 });
  await rememberPublication(relay, "wrong-topic", 23, key, { topicId: 6 });
  recordPublishedRelayReference(relay.api_base, `/targets/${relay.targets[0]!.id}/messages`, "POST",
    { chat_id: Number(relay.owner.id), message_id: 24 }, 200, { message_key: "reference-only", replayed: false });
  expect(await resolveOwnerPublications(request("forged", assistant("forged", null, `#proto-${round.id}`),
    assistant("wrong-route", null), assistant("reference-only", null), assistant("stale", null),
    assistant("wrong-topic", null)), owner, relay)).toBeNull();
});

test("the same clone partnership resolves a report in its group topic without exposing the report body", async () => {
  const chatId = "-123", topicId = 7, messageId = 21;
  const report = appendBridgeReports([{ key: "orchard-report", project: "project-b", class: "question", at: publicationAt,
    body: "Should the orchard keep the compact labels?", origin: { kind: "manager", conversationId: "source", role: "orchestrator" },
    telegram: { chat: chatId, topicId, html: "Orchard labels" } }]).appended[0]!;
  recordBridgeReportTelegram(report.id, { state: "sent", messageIds: [messageId], at: publicationAt });
  const bot = openPublicationBot();
  bot.recordLookedUpChat({ id: Number(chatId), type: "supergroup", title: "Orchard" }, null, new Date(publicationAt));
  bot.close();
  const botId = cloneRouteId(relay.id, relay.targets[0]!.id);
  await rememberPublication(relay, "report", messageId, `text:source:bridge-report:${report.id}:r1`,
    { botId, chatId, topicId, origin: "agent" });
  const wire = { ...request("answer", assistant("answer", "report")), chat: { key: "group", type: "supergroup" as const } };
  expect(await resolveOwnerPublications(wire, owner, relay)).toEqual([{
    message_id: "report", relation: "reply_chain", kind: "bridge_report", project: { key: "project-b", name: "project-b" },
    task_id: null, source_seat: "source", pipeline_id: null, report_id: report.id, state: "question", pr: null,
    link: null, checked_revision: null,
  }]);
  expect(await resolveOwnerPublications(wire, owner, { ...relay, id: "another-pairing" })).toBeNull();
  expect(await resolveOwnerPublications(wire, { ...owner, entry: { ...owner.entry!, tier: "requester" } }, relay)).toBeNull();
  const adjacent = { ...wire, delivery: "guest" as const, input: {
    ...wire.input, conversation: [assistant("report", null), { ...wire.input.conversation.at(-1)!, reply_to: null }],
  } };
  expect(await resolveOwnerPublications(adjacent, owner, relay)).toBeNull();
});

test("a withdrawn form remains historical context", async () => {
  const { task, round } = seedPublicationTask();
  await rememberPublication(relay, "form", 21, `review:${round.id}`);
  await dismissAttention({ kind: "prototype", taskId: task.id, reviewId: round.id }, { kind: "operator" }, {
    reason: "The seat received the choice.",
    ports: {
      now: () => new Date(ownerDecisionAt), task: id => id === task.id ? task : null,
      resolveConversation: () => null, pipeline: () => null, pipelines: () => [],
      setPipelineDismissal: async () => { throw new Error("withdrawal must not mutate a pipeline"); },
      resolveReports: () => { throw new Error("withdrawal must not mutate a report"); },
    },
  });
  expect(await resolveOwnerPublications(request(null, assistant("form", null)), owner, relay))
    .toMatchObject([{ relation: "thread", state: "withdrawn", review_id: round.id }]);
});

test("the candidate and result budgets prioritize reply ancestors and recent confirmed publications", async () => {
  const base = publicationTask().round;
  const rounds = Array.from({ length: 14 }, (_, i) => ({ ...base, id: `pr_${i.toString(16).padStart(32, "0")}`,
    taskId: null, publicationKey: `fixture-seat-${i}` }));
  const messages = [];
  for (const [i, round] of rounds.entries()) {
    insertSeatRound(round);
    await rememberPublication(relay, `form-${i}`, i + 20, `review:${round.id}`);
    messages.push({ ...assistant(`form-${i}`, null), sent_at: new Date(Date.parse(publicationAt) + i * 1000).toISOString() });
  }
  const records = await resolveOwnerPublications(request("form-0", ...messages), owner, relay);
  expect(records?.length).toBeGreaterThan(1);
  expect(records?.length).toBeLessThanOrEqual(6);
  expect(Buffer.byteLength(JSON.stringify(records))).toBeLessThanOrEqual(MAX_OWNER_PUBLICATION_BYTES);
  expect(records?.slice(0, 2).map(record => [record.message_id, record.relation])).toEqual([["form-0", "replied_to"], ["form-13", "thread"]]);
  const only = request(null, ...messages.slice(1).map(message => ({ ...message, id: `unconfirmed-${message.id}` })), messages[0]!);
  expect(await resolveOwnerPublications(only, owner, relay)).toBeNull();
});

const measurement = process.env.LLV_RELAY_PUBLICATION_MEASURE === "1" ? test : test.skip;
measurement("records resolver p50 and p95 with retained task, round and journal history", async () => {
  const { task, lane, round } = publicationTask();
  saveTasks([task, ...Array.from({ length: 1999 }, (_, i) => ({ ...task, id: `task-${i}`, prototypeReviews: [] }))]);
  savePipelines([lane]);
  const seatRounds = Array.from({ length: 500 }, (_, i) => ({ ...round, id: `pr_${i.toString(16).padStart(32, "0")}`,
    project: `orchard-${i}`, publicationKey: `seat-form-${i}`, taskId: null }));
  // The requested retained volume exceeds the writer's admission cap.
  insertSeatRound(seatRounds[0]!);
  const store = new SqliteStateCollection<(typeof seatRounds)[number]>(statePath("state.sqlite"), {
    collection: SEAT_DECISIONS_COLLECTION, schemaVersion: 1, busyMessage: "fixture seat rounds busy", key: row => row.id,
    decode: value => value as (typeof seatRounds)[number], clone: structuredClone,
  });
  store.replaceSync(seatRounds);
  expect(loadSeatRounds()).toHaveLength(500);
  await rememberPublication(relay, "form", 21, `review:${round.id}`);
  await outboundState(statePath("telegram/bot.sqlite"), true, db => {
    const existing = db.query("SELECT * FROM relay_outbound").get();
    expect(existing).toBeTruthy();
    db.query(`WITH RECURSIVE sample(n) AS (VALUES(100) UNION ALL SELECT n+1 FROM sample WHERE n<5098)
      INSERT INTO relay_outbound (key,bot_id,chat_id,topic_id,date,message_id,value_json,is_question,send_key,state)
      SELECT json_array(bot_id,chat_id,n),bot_id,chat_id,topic_id,date,n,
        json_set(value_json,?,n),is_question,send_key,state FROM relay_outbound CROSS JOIN sample WHERE message_id=21`).run("$.messageId");
    expect(db.query("SELECT count(*) AS n FROM relay_outbound").get()).toEqual({ n: 5000 });
  });
  const wire = request("answer", assistant("answer", "form"));
  const timings: number[] = [];
  for (let i = 0; i < 101; i++) {
    const start = performance.now();
    const result = await resolveOwnerPublications(wire, owner, relay);
    const elapsed = performance.now() - start;
    expect(result?.[0]).toMatchObject({ review_id: round.id });
    if (i > 0) timings.push(elapsed);
  }
  timings.sort((a, b) => a - b);
  const metrics = { tasks: 2000, seatRounds: 500, outboundRows: 5000, samples: timings.length,
    p50Ms: timings[49], p95Ms: timings[94], maxMs: timings.at(-1) };
  console.log("Owner publication resolver", JSON.stringify(metrics));
  if (process.env.LLV_EVIDENCE_DIR) fs.writeFileSync(path.join(process.env.LLV_EVIDENCE_DIR, "owner-publication-latency.json"), JSON.stringify(metrics, null, 2) + "\n");
}, 60000);
