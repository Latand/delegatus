import { afterEach, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { updateRelayStore } from "@/lib/externalRelay/store";
import { destinationRelay, destinationTarget } from "@/lib/externalRelay/ownerDestination.fixture";
import * as bot from "@/lib/telegram/bot/service";
import { TelegramBotStore } from "@/lib/telegram/bot/store";
import { FakeBotTransport, fakeBotToken, ok, refused, unreachable } from "@/lib/telegram/bot/fakeTransport";
import { createBotApiTransport } from "@/lib/telegram/bot/transport";
import { publishPOST, resendTelegramPOST } from "./http";
import { NextRequest } from "next/server";
import { saveTasks, loadTasks } from "@/lib/tasks/store";
import { findPrototypeRound, mutatePrototypeRound, roundDirectory, storedMediaPath, prototypeRoot } from "./store";
import { clearSeatRoundsForTests, insertSeatRound, loadSeatRounds } from "./seatRounds";
import { prototypeWorld, type PrototypeWorld } from "./world";
import { criticLane } from "./criticGate.fixture";
import { telegramRound, telegramTask } from "./telegram.fixture";
import { prototypeSlides, renderPrototypeTelegram, postPrototypeReviewToTelegram, renderPrototypeTelegramSummary } from "./telegramPost";
import { prototypeTelegramLink } from "./telegramLink";
import { safeTelegramPost } from "./telegramPostFailure";
import { markTelegramPostSeatNotified, telegramPostSignals, type TelegramPostSignalDelivery } from "./telegramPostSignals";
import { dismissAttention } from "@/lib/attention/dismissals";
import type { PrototypeDecision, PrototypeReviewRound, PrototypeTelegramPost } from "./types";
import { readPrototypeReviews } from "./read";
import { setProjectPresentation } from "@/lib/projects/presentation";
import * as claude from "@/lib/accounts/claude";
import { decodeHTML } from "entities";
import { matchPrototypeAnswer, prototypeReference } from "./telegramAnswer";
import { startTestRelay } from "@/lib/externalRelay/testRelay";
import { cloneMethodDescriptor, cloneMethodLimits, cloneMethodsNow, decodeCloneMultipart } from "@/lib/externalRelay/cloneMethods.fixture";
import { cloneReceipt } from "@/lib/externalRelay/clone.fixture";
import { CloneDirectory } from "@/lib/externalRelay/cloneDirectory";
import { sendAsClone } from "@/lib/externalRelay/cloneSend";
import { requestSchema } from "@/lib/externalRelay/protocol";
import { sampleRequest } from "@/lib/externalRelay/request.fixture";
import { runClaimedRequest } from "@/lib/externalRelay/runner";
import { resetPrototypeDeliveryWorkerForTests, sweepPrototypeDeliveries } from "./deliveryWorker";
import { seedProjectCatalogForTests } from "@/lib/scanner/projectCatalogStore";
import { seatTickSignalVersion, seatTickWakeCommit } from "@/lib/monitor/seatTick";
import { seatTickStateForEpoch } from "@/lib/monitor/seatTickState";
import { emptySeatTickState } from "@/lib/monitor/types";

const roots: string[] = [];
const restores: Array<() => void> = [];
const services: bot.TelegramBotService[] = [];
const transports: FakeBotTransport[] = [];
afterEach(async () => {
  for (const restore of restores.splice(0)) restore();
  for (const service of services.splice(0)) await service.remove();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
  for (const transport of transports.splice(0)) {
    expect(transport.callsOf("sendPoll")).toHaveLength(0);
    expect(transport.callsOf("stopPoll")).toHaveLength(0);
  }
});
async function connected(publicationTarget?: bot.TelegramBotDependencies["publicationTarget"], clones?: bot.TelegramBotDependencies["clones"]) {
  const root = await fs.mkdtemp(path.join(process.env.TMPDIR!, "rich-post-")); roots.push(root);
  const store = new TelegramBotStore(path.join(root, "bot.sqlite"));
  const transport = new FakeBotTransport(); transports.push(transport);
  let token: string | null = null;
  const published: string[] = [];
  const service = new bot.TelegramBotService({ ...bot.productionTelegramBotDependencies(), clones, openStore: () => store,
    removeStoreFiles: () => {}, transportFor: () => transport, now: () => new Date("2026-10-11T13:00:00Z"), saveToken: t => { token = t; }, removeToken: () => { token = null; },
    withStoredToken: consume => token ? consume(token, "42") : null, publishMessage: receipt => { published.push(receipt.text); },
    ...(publicationTarget ? { publicationTarget } : {}) });
  services.push(service);
  transport.script("getMe", ok({ id: 42, is_bot: true, first_name: "Fixture" }));
  await service.connect(fakeBotToken()); await service.stopPoller();
  transport.script("getUpdates", ok([{ update_id: 1, message: { message_id: 1, date: 1, text: "Fixture", chat: { id: -42, type: "group", title: "Reports" } } }]));
  await service.pollOnce(new AbortController().signal);
  service.setChat("-42", "reports", true);
  const factory = spyOn(bot, "telegramBotService").mockReturnValue(service);
  restores.push(() => factory.mockRestore());
  return { service, transport, store, published };
}

describe("pipeline and seat Telegram destinations", () => {
  const seat: PrototypeWorld = { ...prototypeWorld,
    caller: () => ({ conversationId: "conversation_seat", project: "project-a" }),
    stage: () => null, orchestrator: () => "conversation_seat" };
  const stage: PrototypeWorld = { ...seat,
    caller: () => ({ conversationId: "conversation_stage", project: "project-a" }),
    stage: () => ({ taskIds: ["task-prototype"], project: "project-a",
      source: { conversationId: "conversation_stage", pipelineId: "prototype-lane", stageId: "publish", attempt: 1 } }),
    pipeline: () => criticLane() };
  const request = (body: unknown) => new NextRequest("http://localhost/api/prototype-reviews", {
    method: "POST", headers: { host: "localhost" }, body: JSON.stringify(body) });
  const form = (key: string) => ({ clientRequestId: key, title: "Review", questions: telegramRound().questions });
  const pairing = () => destinationRelay([
    { ...destinationTarget("hosted"), answered_by: "service" },
    destinationTarget("owner", true),
    { ...destinationTarget("unconfigured"), answered_by: "service", engine: null, model: null },
  ]);
  beforeEach(() => {
    setSystemTime(new Date("2026-10-20T11:00:00Z"));
    saveTasks([telegramTask([])]);
    clearSeatRoundsForTests();
    updateRelayStore(s => ({ ...s, relays: [pairing()] }));
  });
  afterEach(() => { setSystemTime(); });
  async function sender() {
    const fixture = await connected();
    fixture.transport.handlers.getChat = () => ok({ id: 41, type: "private", first_name: "Owner" });
    let messageId = 10;
    fixture.transport.handlers.sendRichMessage = () => ok({ message_id: messageId++, date: 1 });
    fixture.transport.handlers.sendPoll = () => ok({ message_id: messageId++, date: 1 });
    return fixture;
  }
  async function publish(world: PrototypeWorld, input: ReturnType<typeof form> & Record<string, unknown>) {
    const response = await publishPOST(request(input), world);
    expect(response.status).toBe(200);
    const { taskId, reviewId } = await response.json();
    return findPrototypeRound(taskId, reviewId)!;
  }
  test("a stage carousel and seat forms with and without a task reach the same owner", async () => {
    const { transport } = await sender();
    const root = await fs.mkdtemp(path.join(process.env.HOME!, "stage-review-")); roots.push(root);
    const image = path.join(root, "frame.png");
    await sharp({ create: { width: 40, height: 40, channels: 3, background: "white" } }).png().toFile(image);
    await setProjectPresentation("project-a", { name: "Garden Studio" }, "operator");
    const round = await publish(stage, { ...form("stage-carousel"), variants: [{ number: 1, name: "Compact",
      description: "Keeps controls together.", frames: [{ path: image, caption: "Layout" }] }] });
    expect(round.source).toEqual({ conversationId: "conversation_stage", pipelineId: "prototype-lane", stageId: "publish", attempt: 1 });
    expect(round.telegramPost?.state).toBe("sent");
    expect((await publish(seat, form("seat-form"))).telegramPost?.state).toBe("sent");
    expect((await publish(seat, { ...form("seat-task-form"), taskId: "task-prototype" })).telegramPost?.state).toBe("sent");
    expect(transport.callsOf("sendRichMessage").map(call => call.params.chat_id)).toEqual([41, 41, 41]);
    expect((transport.callsOf("sendRichMessage")[0]!.params.rich_message as { media: unknown[] }).media).toHaveLength(1);
    for (const call of transport.callsOf("sendRichMessage")) {
      const { markdown } = call.params.rich_message as { markdown: string };
      expect(markdown).toContain("Проєкт: <b>Garden Studio</b>");
      for (const question of form("fixture").questions!) {
        expect(markdown).toContain(question.text);
        for (const option of question.options) expect(markdown).toContain(option.label + (option.recommended ? " ✅" : ""));
      }
      expect(markdown).toContain("Повне рев’ю у Delegatus");
      expect(markdown).toContain("Скопіювати рекомендовані");
      expect(markdown).toContain("Дайте текстову відповідь на це повідомлення.");
    }
    expect(findPrototypeRound(round.taskId, round.id)?.telegramPolls).toBeUndefined();
  });
  test("stage and seat resend a stage review after its target returns, with replay sending once", async () => {
    const { transport } = await sender();
    updateRelayStore(s => ({ ...s, relays: [destinationRelay([])] }));
    const round = await publish(stage, form("initially-no-target"));
    expect(round.telegramPost).toMatchObject({ state: "failed", reason: "no_target" });
    updateRelayStore(s => ({ ...s, relays: [pairing()] }));
    const legacy = { key: round.id, questions: [{ questionId: "place", state: "sent" as const, messageId: 13 }] };
    mutatePrototypeRound(round.taskId, round.id, held => { held.telegramPolls = legacy; });
    for (const [caller, world] of [["stage", stage], ["seat", seat]] as const) {
      const body = { reviewId: round.id, clientRequestId: `resend-${caller}` };
      for (let replay = 0; replay < 2; replay++) {
        const response = await resendTelegramPOST(request(body), world);
        expect(response.status).toBe(200);
        expect((await response.json()).telegramPost).toMatchObject({ state: "sent" });
      }
    }
    expect(transport.callsOf("sendRichMessage").map(call => call.params.chat_id)).toEqual([41]);
    for (const call of transport.callsOf("sendRichMessage")) {
      const { markdown } = call.params.rich_message as { markdown: string };
      expect(markdown).toContain("Where should this live?");
      expect(markdown).toContain("Existing review ✅");
    }
    expect(findPrototypeRound(round.taskId, round.id)?.telegramPolls).toEqual(legacy);
  });
  test.each(["no_relay", "paused", "no_target", "not_configured", "invalid_owner"] as const)(
    "destination configuration %s stays out of wake signals across publications and fresh-key resends", async reason => {
      const { transport } = await sender();
      const relay = destinationRelay();
      if (reason === "paused") relay.paused = true;
      if (reason === "no_target") relay.targets = [];
      if (reason === "not_configured") relay.targets = [{ ...destinationTarget("unconfigured"), engine: null, model: null }];
      if (reason === "invalid_owner") relay.owner.id = "0";
      updateRelayStore(s => ({ ...s, relays: reason === "no_relay" ? [] : [relay] }));
      const rounds = [
        await publish(stage, form(`missing-${reason}-stage`)),
        await publish(seat, form(`missing-${reason}-seat`)),
        await publish(seat, { ...form(`missing-${reason}-task`), taskId: "task-prototype" }),
      ];
      const signals = () => telegramPostSignals("project-a", loadTasks(), loadSeatRounds("project-a"));
      for (const round of rounds) expect(round.telegramPost).toMatchObject({ state: "failed", reason });
      expect(signals()).toEqual([]);
      for (const round of rounds) {
        for (const [caller, world] of [["stage", stage], ["seat", seat]] as const) {
          const clientRequestId = `still-missing-${reason}-${caller}`;
          const response = await resendTelegramPOST(request({ reviewId: round.id, clientRequestId }), world);
          expect(response.status).toBe(200);
          expect((await response.json()).telegramPost).toEqual(round.telegramPost);
          expect(findPrototypeRound(round.taskId, round.id)!.telegramPost).toEqual(round.telegramPost);
          expect(findPrototypeRound(round.taskId, round.id)!.questions).toEqual(round.questions);
          expect(signals()).toEqual([]);
        }
      }
      expect(transport.callsOf("getChat")).toHaveLength(0);
      expect(transport.callsOf("sendRichMessage")).toHaveLength(0);
      updateRelayStore(s => ({ ...s, relays: [pairing()] }));
      const response = await resendTelegramPOST(request({ reviewId: rounds[0]!.id, clientRequestId: `still-missing-${reason}-seat` }), seat);
      expect(response.status).toBe(200);
      expect((await response.json()).telegramPost.state).toBe("sent");
      expect(transport.callsOf("sendRichMessage")).toHaveLength(1);
      expect(signals()).toEqual([]);
    });
  test.each(["forbidden", "send_uncertain", "unavailable", "destination_unavailable", "future_reason", "toString", "constructor", "__proto__", undefined])(
    "delivery failure %s keeps its task and seat wake signals", reason => {
      const taskRound = telegramRound("delivery-task");
      const seatRound = { ...telegramRound("delivery-seat"), taskId: null };
      taskRound.telegramPost = { key: "task-send", state: "failed", at: "2026-10-20T11:00:00.000Z", reason };
      seatRound.telegramPost = { key: "seat-send", state: "uncertain", at: "2026-10-20T11:00:00.000Z", reason };
      const signals = telegramPostSignals("project-a", [telegramTask([taskRound])], [seatRound]);
      expect(signals).toHaveLength(2);
      expect(signals.map(signal => signal.id)).toEqual([
        `prototype-telegram:${taskRound.id}:task-send`, `prototype-telegram:${seatRound.id}:seat-send`,
      ]);
      expect(signals.every(signal => signal.actionable)).toBe(true);
      expect(signals[0]!.label).toContain("resend_prototype_review_telegram");
      expect(signals[1]!.label).toContain("existing receipt");
      expect(telegramPostSignals("project-b", [telegramTask([taskRound])], [seatRound])).toEqual([]);
    });
  test("a transient post failure wakes the seat and an explicit resend delivers it", async () => {
    const { transport } = await sender();
    transport.script("sendRichMessage", refused(429, "Too Many Requests"));
    const round = await publish(seat, form("transient-post"));
    expect(round.telegramPost).toMatchObject({ state: "failed", reason: "rate_limited" });
    expect(telegramPostSignals("project-a", [], loadSeatRounds("project-a")))
      .toMatchObject([{ actionable: true, id: `prototype-telegram:failure:${round.id}:${round.telegramPost!.failureId}` }]);
    const response = await resendTelegramPOST(request({ reviewId: round.id, clientRequestId: "retry-transient" }), seat);
    expect(response.status).toBe(200);
    expect((await response.json()).telegramPost).toMatchObject({ state: "sent", key: round.id });
    expect(transport.callsOf("sendRichMessage")).toHaveLength(2);
    expect(telegramPostSignals("project-a", [], loadSeatRounds("project-a"))).toEqual([]);
  });
  test.each(["landed", "landed then rotated", "outstanding"] as const)(
    "a same-key retry raises a new terminal failure with the older wake %s", async older => {
      const { transport } = await sender();
      transport.script("sendRichMessage", refused(429, "Too Many Requests"), refused(403, "Forbidden"));
      const round = await publish(seat, form("same-key-retry"));
      expect(round.telegramPost).toMatchObject({ state: "failed", reason: "rate_limited" });
      expect(typeof round.telegramPost?.failureId).toBe("string");
      const signals = (delivery?: TelegramPostSignalDelivery) => telegramPostSignals("project-a", [], loadSeatRounds("project-a"), delivery);
      const [oldSignal] = signals();
      const recipient = { conversationId: "conversation_seat", seatEpoch: 7 };
      const version = seatTickSignalVersion(oldSignal!, recipient);
      const line = `- [signal] ${oldSignal!.id} — ${oldSignal!.label}`;
      const commit = { proposal: false, reasons: [], fingerprint: "old-wake", eventsThrough: 0, children: [],
        itemsShown: [version], itemLines: [{ version, line }], telegramFailuresShown: [{ id: oldSignal!.id, version }] };
      const pendingWake = { ...emptySeatTickState(), seatEpoch: 7, outstandingWake: {
        ...recipient, clientMessageId: "old-wake", operationId: null, text: `Wake\n\nItems:\n${line}\n`, commit,
      } };
      const land = () => seatTickWakeCommit(pendingWake, commit, Date.now());
      let ledger: ReturnType<typeof land> = pendingWake;
      if (older !== "outstanding") {
        ledger = land();
        if (older === "landed") expect(signals({ landed: ledger.telegramFailuresShown })).toEqual([]);
        else ledger = seatTickStateForEpoch(ledger, 8);
      }

      const response = await resendTelegramPOST(request({ reviewId: round.id, clientRequestId: "retry-same-key" }), seat);
      expect(response.status).toBe(200);
      const { telegramPost: post } = await response.json();
      expect(post).toMatchObject({ key: round.id, at: round.telegramPost!.at, state: "failed", reason: "forbidden" });
      expect(typeof post.failureId).toBe("string");
      expect(post.failureId).not.toBe(round.telegramPost!.failureId);
      expect(transport.callsOf("sendRichMessage")).toHaveLength(2);
      expect(markTelegramPostSeatNotified(round, recipient)).toBe(false);
      if (older === "outstanding") {
        expect(signals()).toMatchObject([{ label: expect.stringContaining("forbidden") }]);
        ledger = land();
      }
      expect(ledger.telegramFailuresShown).toEqual([{ id: oldSignal!.id, ...recipient }]);
      const newId = `prototype-telegram:failure:${round.id}:${post.failureId}`;
      expect(signals({ landed: ledger.telegramFailuresShown })).toMatchObject([{ id: newId, label: expect.stringContaining("forbidden") }]);
      expect(findPrototypeRound(null, round.id)!.telegramPost).toEqual(post);
    });

  test("a real service refusal keeps provider values and credential fragments out of logs, state and wakes", async () => {
    const { transport, store } = await sender();
    const title = "Confidential orchard plans";
    const handle = ["@", "fixture_orchard"].join("");
    const chatRef = `chat_id=${[7, 3].join("")}`;
    const fragment = "sample-orchard-fragment-".padEnd(30, "x");
    const botId = "7654321";
    const wireToken = `bot${botId}:${fragment}`;
    transport.script("sendRichMessage", refused(403, `Forbidden in ${title}, ${chatRef}, ${handle}, ${wireToken}`));
    const logs = (["warn", "error", "log"] as const).map(method => spyOn(console, method).mockImplementation(() => {}));
    restores.push(...logs.map(log => () => log.mockRestore()));
    const round = await publish(seat, form("private-refusal"));
    const diagnostic = "TelegramBotError[forbidden]: Telegram refused permission to post";
    expect(round.telegramPost).toMatchObject({ state: "failed", reason: "forbidden", reasonDetail: diagnostic });
    expect(transport.callsOf("sendRichMessage")).toHaveLength(1);
    const journal = store.sendRow("prototype-review", round.id);
    expect(journal).toMatchObject({ state: "failed", errorCode: "forbidden" });
    const wakes = telegramPostSignals("project-a", [], loadSeatRounds("project-a"));
    expect(wakes).toMatchObject([{ label: expect.stringContaining(diagnostic) }]);
    expect(logs[0]).toHaveBeenCalledWith("prototype Telegram post refused", "forbidden", diagnostic);
    for (const output of [round.telegramPost, journal, wakes, logs.flatMap(log => log.mock.calls)]) {
      const rendered = JSON.stringify(output);
      for (const privateValue of [title, chatRef, handle.slice(1), botId, fragment.slice(0, 15), fragment.slice(-15)]) {
        expect(rendered).not.toContain(privateValue);
      }
    }
  });
  test("a real 429 keeps the retry delay typed and scrubs it from the persisted refusal prose", async () => {
    const { transport, store } = await sender();
    const delay = 4321;
    transport.script("sendRichMessage", refused(429, `Too Many Requests: retry after ${delay}`, { retryAfterSeconds: delay }));
    const round = await publish(seat, form("private-rate-limit"));
    const journal = store.sendRow("prototype-review", round.id);
    expect(round.telegramPost).toMatchObject({ state: "failed", reason: "rate_limited",
      reasonDetail: "TelegramBotError[rate_limited]: Telegram is rate-limiting this send" });
    expect(journal).toMatchObject({ state: "failed", errorCode: "rate_limited", attempts: [
      { code: "rate_limited", reason: "Telegram is rate-limiting this send", retryAfterSeconds: delay },
    ] });
    expect(journal!.attempts[0]!.reason).not.toContain(String(delay));
  });
  test("a same-key replay projects a legacy failed receipt without changing its delivery credit", async () => {
    const { transport } = await sender();
    const round = await publish(seat, form("legacy-replay"));
    const legacyDetail = "private legacy provider text 7742";
    mutatePrototypeRound(null, round.id, held => { held.telegramPost = {
      key: `${round.id}:resend:legacy-replay-key`, state: "failed", at: "2026-10-01T00:00:00.000Z",
      reason: "forbidden", reasonDetail: legacyDetail,
      seatNotified: { at: "2026-10-02T00:00:00.000Z", conversationId: "conversation_old_seat", seatEpoch: 5 },
    }; });
    const response = await resendTelegramPOST(request({ reviewId: round.id, clientRequestId: "legacy-replay-key" }), seat);
    const { telegramPost } = await response.json();
    expect(response.status).toBe(200);
    expect(telegramPost).toMatchObject({ state: "failed", reason: "forbidden",
      reasonDetail: "TelegramBotError[forbidden]: Telegram refused permission to post",
      seatNotified: { conversationId: "conversation_old_seat", seatEpoch: 5 } });
    expect(JSON.stringify(telegramPost)).not.toContain(legacyDetail);
    expect(transport.callsOf("sendRichMessage")).toHaveLength(1);
    expect(findPrototypeRound(null, round.id)!.telegramPost).toMatchObject({ reasonDetail: legacyDetail,
      seatNotified: { conversationId: "conversation_old_seat", seatEpoch: 5 } });
  });
  test("fresh-key recovery settles confirmed receipts and fences pending receipts before pairing checks", async () => {
    const { service, transport, store } = await sender();
    const confirmed = telegramRound("confirmed-before-pairing");
    saveTasks([telegramTask([confirmed])]);
    const oldKey = `${confirmed.id}:previous`;
    transport.handlers.sendRichMessage = () => ok({ message_id: 31, date: 6 });
    await service.sendOwnerReview({ clientRequestId: oldKey, message: renderPrototypeTelegram(confirmed, []) });
    await mutatePrototypeRound(confirmed.taskId, confirmed.id, held => {
      held.telegramPost = { key: oldKey, state: "failed", at: "2026-10-20T11:00:00.000Z", reason: "rate_limited" };
    });
    updateRelayStore(s => ({ ...s, relays: [{ ...destinationRelay(), pairedAt: "2026-10-12T13:00:00Z" }] }));
    const sentResponse = await resendTelegramPOST(request({ reviewId: confirmed.id, clientRequestId: "fresh-confirmed" }), seat);
    expect((await sentResponse.json()).telegramPost).toMatchObject({ state: "sent", key: oldKey });
    expect(transport.callsOf("sendRichMessage")).toHaveLength(1);

    const pending = telegramRound("pending-before-pairing");
    saveTasks([telegramTask([pending])]);
    const pendingKey = `${pending.id}:previous`;
    store.claimSend("prototype-review", pendingKey, "41", new Date("2026-10-20T11:00:00.000Z"), "saved-plan");
    await mutatePrototypeRound(pending.taskId, pending.id, held => {
      held.telegramPost = { key: pendingKey, state: "failed", at: "2026-10-20T11:00:00.000Z", reason: "rate_limited" };
    });
    const pendingResponse = await resendTelegramPOST(request({ reviewId: pending.id, clientRequestId: "fresh-pending" }), seat);
    expect((await pendingResponse.json()).telegramPost).toMatchObject({ state: "uncertain", reason: "send_uncertain", key: pendingKey });
    expect(transport.callsOf("sendRichMessage")).toHaveLength(1);
  });
  test("a pending resend retains its predecessor receipt key across worker recovery", async () => {
    const { service, transport, store } = await sender();
    const round = telegramRound("pending-resend-predecessor");
    saveTasks([telegramTask([round])]);
    const oldKey = `${round.id}:legacy`;
    store.claimSend("prototype-review", oldKey, "41", new Date("2026-10-20T11:00:00.000Z"), "saved-plan");
    await mutatePrototypeRound(round.taskId, round.id, held => {
      held.telegramPost = { key: oldKey, state: "failed", at: "2026-10-20T11:00:00.000Z", reason: "unavailable" };
    });
    const sendOwnerReview = spyOn(service, "sendOwnerReview").mockRejectedValue(new Error("simulated stop after pending commit"));
    await postPrototypeReviewToTelegram(round, `${round.id}:resend`);
    sendOwnerReview.mockRestore();
    expect(findPrototypeRound(round.taskId, round.id)?.telegramPost).toMatchObject({
      key: `${round.id}:resend`, reconcileClientRequestId: oldKey, state: "failed", reason: "unavailable",
    });
    expect(transport.callsOf("sendRichMessage")).toHaveLength(0);

    await mutatePrototypeRound(round.taskId, round.id, held => { held.telegramPost!.state = "pending"; });
    await postPrototypeReviewToTelegram(findPrototypeRound(round.taskId, round.id)!, `${round.id}:resend`);
    expect(findPrototypeRound(round.taskId, round.id)?.telegramPost).toMatchObject({
      key: `${round.id}:resend`, reconcileClientRequestId: oldKey, state: "uncertain", reason: "send_uncertain",
    });
    expect(transport.callsOf("sendRichMessage")).toHaveLength(0);
  });
  test("a changed destination refusal updates the stored diagnostic without a wake", async () => {
    const { transport } = await sender();
    updateRelayStore(s => ({ ...s, relays: [destinationRelay([])] }));
    const round = await publish(seat, form("changed-destination-refusal"));
    expect(round.telegramPost?.destinationDetail).toBe("no_destination");
    updateRelayStore(s => ({ ...s, relays: [destinationRelay([{ ...destinationTarget("disabled"), enabled: false }])] }));
    const response = await resendTelegramPOST(request({ reviewId: round.id, clientRequestId: "changed-refusal" }), seat);
    expect(response.status).toBe(200);
    expect((await response.json()).telegramPost).toMatchObject({ state: "failed", reason: "no_target",
      destinationDetail: "destination_disabled", key: `${round.id}:resend:changed-refusal` });
    expect(findPrototypeRound(null, round.id)!.telegramPost?.destinationDetail).toBe("destination_disabled");
    expect(telegramPostSignals("project-a", [], loadSeatRounds("project-a"))).toEqual([]);
    expect(transport.callsOf("sendRichMessage")).toHaveLength(0);
  });
  test("genuinely missing, disabled or service-only targets report no_target for both callers and resend", async () => {
    const { transport } = await sender();
    const targets = [[], [{ ...destinationTarget("disabled"), enabled: false }],
      [{ ...destinationTarget("hosted"), answered_by: "service" as const }],
      [{ ...destinationTarget("disabled-owner"), enabled: false }, { ...destinationTarget("hosted"), answered_by: "service" as const }]];
    const details = ["no_destination", "destination_disabled", "service_only", "not_answered_by_owner"] as const;
    for (const [index, absent] of targets.entries()) {
      updateRelayStore(s => ({ ...s, relays: [destinationRelay(absent)] }));
      for (const [caller, world] of [["stage", stage], ["seat", seat]] as const) {
        const round = await publish(world, form(`no-target-${index}-${caller}`));
        const expected = { state: "failed", reason: "no_target", destinationDetail: details[index] } as const;
        expect(round.telegramPost).toEqual({ ...expected, key: round.id, at: "2026-10-20T11:00:00.000Z" });
        const response = await resendTelegramPOST(request({ reviewId: round.id, clientRequestId: `missing-${index}-${caller}` }), seat);
        expect(response.status).toBe(200);
        expect((await response.json()).telegramPost).toEqual(round.telegramPost);
        expect(findPrototypeRound(round.taskId, round.id)!.telegramPost).toMatchObject(expected);
      }
    }
    expect(transport.callsOf("getChat")).toHaveLength(0);
    expect(transport.callsOf("sendRichMessage")).toHaveLength(0);
  });
  test("a refusal records the selection that refused even if the destination returns before recording", async () => {
    const { service, transport } = await sender();
    const send = service.sendOwnerReview.bind(service);
    const refusal = spyOn(service, "sendOwnerReview").mockImplementation(async (...args) => {
      const result = await send(...args);
      updateRelayStore(s => ({ ...s, relays: [pairing()] }));
      return result;
    });
    try {
      updateRelayStore(s => ({ ...s, relays: [destinationRelay([])] }));
      const round = await publish(stage, form("refusal-snapshot"));
      expect(round.telegramPost).toMatchObject({ state: "failed", reason: "no_target", destinationDetail: "no_destination" });
      const response = await resendTelegramPOST(request({ reviewId: round.id, clientRequestId: "recovered-snapshot" }), stage);
      expect((await response.json()).telegramPost).toMatchObject({ state: "sent" });
      expect(findPrototypeRound(round.taskId, round.id)!.telegramPost).not.toHaveProperty("destinationDetail");
      expect(transport.callsOf("sendRichMessage")).toHaveLength(1);
    } finally { refusal.mockRestore(); }
  });
});

test.each(["complete", "uncertain", "revoked", "cooldown", "rollback", "rollback-with-replay", "rollback-without-refresh", "marked-body-limit",
  "legacy-body-limit", "body-limit-cooldown"] as const)(
  "ordered owner carousel parts keep their review reference when %s", async mode => {
  const round = telegramRound(`clone-carousel-${mode}`);
  const directory = roundDirectory(round.id);
  await fs.mkdir(directory, { recursive: true }); roots.push(directory);
  const bytes = await sharp({ create: { width: 40, height: 40, channels: 3, background: "white" } }).png().toBuffer();
  const image = { id: createHash("sha256").update(bytes).digest("hex"), mime: "image/png" as const, bytes: bytes.length };
  await fs.writeFile(storedMediaPath(await fs.realpath(prototypeRoot()), round.id, image), bytes);
  round.variants = [{ number: 1, name: "Preview", description: "", videos: [],
    frames: Array.from({ length: 23 }, (_, index) => ({ image, caption: `Frame ${index + 1}` })) }];
  saveTasks([telegramTask([round])]);
  const pairing = destinationRelay();
  const requests: Array<{ client_key: string; chat_id: number; publication_kind?: unknown;
    rich_message: { markdown: string; media: Array<{ id: string }> } }> = [];
  const requestBodies: Buffer[] = [];
  const accepted = new Map<string, { bytes: Buffer; id: number }>();
  const rollback = mode === "rollback" || mode === "rollback-with-replay" || mode === "rollback-without-refresh";
  const bodyLimit = mode === "marked-body-limit" || mode === "legacy-body-limit" || mode === "body-limit-cooldown";
  const cooldown = mode === "cooldown" || mode === "body-limit-cooldown";
  const limits = cloneMethodLimits();
  if (bodyLimit) {
    // The full unmarked first part is exactly at the advertised boundary.
    await setProjectPresentation(round.project, { name: "project-a" }, "operator");
    limits.max_body_bytes = 5919;
  }
  let descriptorReads = 0;
  let publicationSupported = mode !== "legacy-body-limit";
  let refreshDescriptor!: () => Promise<unknown>;
  let now = cloneMethodsNow;
  const server = await startTestRelay(async (req, body) => {
    if (req.url === "/.well-known/delegatus-relay.json") {
      descriptorReads++;
      const descriptor = cloneMethodDescriptor(server.origin, limits);
      return { body: { ...descriptor, features: publicationSupported ? [...descriptor.features, "relay_publication_kind"] : descriptor.features } };
    }
    if (req.url!.includes("include=chats")) return { body: { targets: [{ target_id: "first", name: "Fixture clone", active: true, chats: [] }] } };
    expect(req.url).toBe("/api/relay/v1/targets/first/send");
    if (Buffer.byteLength(body as Buffer) > limits.max_body_bytes)
      return { status: 413, body: { error: { code: "too_large", key_state: "unused" } } };
    const decoded = await decodeCloneMultipart(req.headers, body as Buffer);
    requests.push(decoded.input as typeof requests[number]);
    requestBodies.push(body as Buffer);
    expect([...decoded.files.keys()]).toEqual(requests.at(-1)!.rich_message.media.map(item => item.id));
    if (mode === "uncertain" && requests.length > 1) return { status: 409, body: { error: { code: "send_uncertain", key_state: "uncertain" } } };
    if (cooldown && requests.length === 2) return { status: 429, body: { error: { code: "rate_limited", key_state: "unused", retry_after_s: 2 } } };
    if (rollback || bodyLimit) {
      const request = requests.at(-1)!;
      const previous = accepted.get(request.client_key);
      if (previous) {
        expect(body).toEqual(previous.bytes);
        return { body: { ...cloneReceipt(previous.id), replayed: true } };
      }
      if (!publicationSupported && Object.hasOwn(request, "publication_kind"))
        return { status: 400, body: { error: { code: "malformed", key_state: "unused" } } };
      const id = 101 + accepted.size;
      accepted.set(request.client_key, { bytes: body as Buffer, id });
      if ((rollback || mode === "body-limit-cooldown") && id === 101) {
        publicationSupported = false;
        if (mode !== "rollback-without-refresh") {
          now += 61_000;
          await refreshDescriptor();
        }
        if (mode === "rollback-with-replay") return { drop: true };
      }
      return { body: cloneReceipt(id) };
    }
    if (mode === "revoked") updateRelayStore(s => ({ ...s, relays: s.relays.map(r => ({ ...r, paused: true })) }));
    if (mode === "complete" && requests.length === 1) now += 61_000;
    return { body: cloneReceipt(100 + requests.length) };
  });
  try {
    const relay = { ...pairing, origin: server.origin, api_base: `${server.origin}/api/relay/v1`, features: ["clone_send_methods"] };
    updateRelayStore(s => ({ ...s, relays: [{ ...pairing, api_base: relay.api_base }] }));
    const clones = new CloneDirectory({ file: path.join(directory, "clone-directory.json"), relays: () => [relay], now: () => now, origin: server.origin });
    refreshDescriptor = () => clones.route(pairing.owner.id, { discoverFileCapabilities: true,
      preferred: { relayId: relay.id, targetId: "first" } });
    const { store, transport } = await connected(undefined, { route: (chat, options) => clones.route(chat, options), peek: chat => clones.peek(chat),
      supportsPublicationKind: route => clones.supportsPublicationKind(route),
      valid: (route, chat) => clones.valid(route, chat), invalidate: (route, kind) => clones.invalidate(route, kind),
      send: (route, input, options) => sendAsClone(route.relay, route.targetId, input, { ...options, now: () => now, sleep: async delay => { now += delay; } }) });
    let posted = await postPrototypeReviewToTelegram(round);
    const sent = mode === "complete" || rollback || bodyLimit;
    expect(posted?.state).toBe(cooldown ? "failed" : sent ? "sent" : "uncertain");
    if (cooldown) {
      expect(posted?.reason).toBe("rate_limited");
      now += 3000;
      posted = await postPrototypeReviewToTelegram(round);
      expect(posted?.state).toBe("sent");
      expect(requests[1]!.client_key).toBe(requests[2]!.client_key);
      expect(requestBodies[1]).toEqual(requestBodies[2]);
    }
    if (mode !== "complete") expect(await postPrototypeReviewToTelegram(round, "fresh-key")).toMatchObject({
      key: posted?.key, state: posted?.state,
    });
    const limit = mode === "revoked" ? 10 : mode === "uncertain" ? 20 : 23;
    const repeated = cooldown || mode === "rollback-with-replay" || mode === "rollback-without-refresh";
    const delivered = repeated ? requests.filter((_, index) => index !== 1) : requests;
    expect(delivered.flatMap(req => req.rich_message.media.map(item => item.id))).toEqual(Array.from({ length: limit }, (_, i) => `v1f${i + 1}`));
    expect(requests.every(req => req.chat_id === Number(pairing.owner.id) && req.rich_message.markdown.includes(prototypeReference(round)))).toBe(true);
    expect(requests.map(req => req.publication_kind)).toEqual(rollback
      ? mode === "rollback" ? ["form", undefined, undefined] : ["form", "form", undefined, undefined]
      : requests.map((_, i) => mode === "legacy-body-limit" || (mode === "body-limit-cooldown" && i > 0) ? undefined : "form"));
    if (mode === "rollback-without-refresh") {
      expect(descriptorReads).toBe(1);
      const { client_key, publication_kind: marker, ...refused } = requests[1]!;
      expect(marker).toBe("form");
      expect(requests[2]).toEqual({ ...refused, client_key: expect.any(String) });
      expect(requests[2]!.client_key).not.toBe(client_key);
    }
    if (rollback) expect([...accepted.values()].map(item => item.id)).toEqual([101, 102, 103]);
    expect(requests.map(req => req.rich_message.markdown.includes("Повне рев’ю у Delegatus")))
      .toEqual(sent || cooldown ? requests.map((_, i) => i === requests.length - 1) : requests.map(() => false));
    for (const req of requests) expect(matchPrototypeAnswer("1a", [telegramTask([round])], undefined, [], req.rich_message.markdown)?.round.id).toBe(round.id);
    if (bodyLimit) {
      expect(descriptorReads).toBe(mode === "body-limit-cooldown" ? 2 : 1);
      expect(accepted.size).toBe(delivered.length);
      expect([...accepted.values()].every(item => item.bytes.length <= limits.max_body_bytes)).toBe(true);
      if (mode === "legacy-body-limit") {
        expect(requests.map(req => req.rich_message.media.length)).toEqual([10, 10, 3]);
        expect(accepted.get(requests[0]!.client_key)?.bytes.length).toBe(limits.max_body_bytes);
      }
    } else {
      expect(new Set(requests.map(req => req.client_key)).size).toBe(Math.ceil(limit / 10) + (mode === "rollback-without-refresh" ? 1 : 0));
    }
    const messageIds = bodyLimit ? [...accepted.values()].map(item => item.id) : [101, 102, 103];
    expect(store.sendRow("prototype-review", round.id)).toMatchObject(sent ? { state: "sent", messageIds, parts: messageIds.length }
      : mode === "cooldown" ? { state: "sent", messageIds: [101, 103, 104], parts: 3 } : { state: "pending" });
    expect(transport.callsOf("sendRichMessage")).toHaveLength(0);
    expect(transport.callsOf("getChat")).toHaveLength(0);
  } finally { await server.close(); }
});

test.each(["exact legacy limit", "PNG-only relay", "impossible limit"] as const)(
  "a single-frame continuation respects the marked multipart limit with %s", async mode => {
  const round = telegramRound("clone-single-frame-limit");
  const directory = roundDirectory(round.id);
  await fs.mkdir(directory, { recursive: true }); roots.push(directory);
  const root = await fs.realpath(prototypeRoot());
  const frames = await Promise.all([9, 0].map(async (compressionLevel, index) => {
    const bytes = await sharp({ create: { width: 40, height: 40, channels: 3, background: index ? "blue" : "white" } })
      .png({ compressionLevel }).toBuffer();
    const image = { id: createHash("sha256").update(bytes).digest("hex"), mime: "image/png" as const, bytes: bytes.length };
    await fs.writeFile(storedMediaPath(root, round.id, image), bytes);
    return { image, caption: `Frame ${index + 1}` };
  }));
  round.variants = [{ number: 1, name: "Preview", description: "", videos: [], frames }];
  saveTasks([telegramTask([round])]);
  const pairing = destinationRelay();
  // The unmarked continuation with the original PNG is 6001 bytes.
  const limits = { ...cloneMethodLimits(), max_files: 1, max_body_bytes: mode === "impossible limit" ? 1200 : 6001,
    ...(mode === "impossible limit" ? { max_total_file_bytes: 1 } : {}) };
  if (mode === "PNG-only relay") limits.files.photo!.mime_types = ["image/png"];
  const received = new Map<string, { bytes: Buffer; kind: unknown; frameIds: string[]; messageId: number }>();
  const textRequests: Array<Record<string, unknown>> = [];
  let sendAttempts = 0;
  const server = await startTestRelay(async (req, body) => {
    if (req.url === "/.well-known/delegatus-relay.json") {
      const descriptor = cloneMethodDescriptor(server.origin, limits);
      return { body: { ...descriptor, features: [...descriptor.features, "relay_publication_kind"] } };
    }
    if (req.url!.includes("include=chats")) return { body: { targets: [{ target_id: "first", name: "Fixture clone", active: true, chats: [] }] } };
    expect(req.url).toBe("/api/relay/v1/targets/first/send");
    sendAttempts++;
    if (!Buffer.isBuffer(body)) {
      if (mode === "impossible limit" && typeof body === "object" && body !== null && typeof (body as Record<string, unknown>).text === "string") {
        textRequests.push(body as Record<string, unknown>);
        return { body: cloneReceipt(101) };
      }
      return { status: 413, body: { error: { code: "too_large", key_state: "unused" } } };
    }
    const bytes = body;
    if (bytes.length > limits.max_body_bytes) return { status: 413, body: { error: { code: "too_large", key_state: "unused" } } };
    const { input, files } = await decodeCloneMultipart(req.headers, bytes);
    const key = String(input.client_key);
    const previous = received.get(key);
    if (previous) {
      expect(bytes).toEqual(previous.bytes);
      return { body: cloneReceipt(previous.messageId, true) };
    }
    const messageId = 101 + received.size;
    received.set(key, { bytes, kind: input.publication_kind, frameIds: [...files.keys()], messageId });
    return { body: cloneReceipt(messageId) };
  });
  try {
    const relay = { ...pairing, origin: server.origin, api_base: `${server.origin}/api/relay/v1`, features: ["clone_send_methods"] };
    updateRelayStore(s => ({ ...s, relays: [{ ...pairing, api_base: relay.api_base }] }));
    const clones = new CloneDirectory({ file: path.join(directory, "clone-directory.json"), relays: () => [relay], now: () => cloneMethodsNow, origin: server.origin });
    const { store, transport } = await connected(undefined, { route: (chat, options) => clones.route(chat, options), peek: chat => clones.peek(chat),
      supportsPublicationKind: route => clones.supportsPublicationKind(route),
      valid: (route, chat) => clones.valid(route, chat), invalidate: (route, kind) => clones.invalidate(route, kind),
      send: (route, input, options) => sendAsClone(route.relay, route.targetId, input, options) });
    const result = await postPrototypeReviewToTelegram(round);
    if (mode === "impossible limit") {
      expect(result).toMatchObject({ state: "sent" });
      expect(sendAttempts).toBe(1);
      expect(textRequests).toHaveLength(1);
      expect(textRequests[0]!.text).toContain(prototypeTelegramLink(round));
      expect(textRequests[0]!.text).toContain("Повне рев’ю у Delegatus");
      expect(received).toHaveLength(0);
    } else {
      expect(result?.state).toBe("sent");
      expect(sendAttempts).toBe(2);
      expect([...received.values()].map(({ kind, frameIds }) => ({ kind, frameIds })))
        .toEqual([{ kind: "form", frameIds: ["v1f1"] }, { kind: "form", frameIds: ["v1f2"] }]);
      expect([...received.values()].every(({ bytes }) => bytes.length <= limits.max_body_bytes)).toBe(true);
      expect(store.sendRow("prototype-review", round.id)).toMatchObject({ state: "sent", messageIds: [101, 102], parts: 2 });
    }
    expect(transport.callsOf("sendRichMessage")).toHaveLength(0);
  } finally { await server.close(); }
});

test("clone carousel batches preserve variant frame order across ten image boundaries", async () => {
  const round = telegramRound("clone-variant-order");
  const directory = roundDirectory(round.id); await fs.mkdir(directory, { recursive: true }); roots.push(directory);
  const bytes = await sharp({ create: { width: 40, height: 40, channels: 3, background: "white" } }).png().toBuffer();
  const image = { id: createHash("sha256").update(bytes).digest("hex"), mime: "image/png" as const, bytes: bytes.length };
  await fs.writeFile(storedMediaPath(await fs.realpath(prototypeRoot()), round.id, image), bytes);
  round.variants = [1, 2].map(number => ({ number, name: `Choice ${number}`, description: "", videos: [],
    frames: Array.from({ length: 26 }, (_, index) => ({ image, caption: `Variant ${number} frame ${index + 1}` })) }));
  saveTasks([telegramTask([round])]);
  const pairing = destinationRelay(); let now = cloneMethodsNow;
  const requests: Array<{ rich_message: { markdown: string; media: Array<{ id: string }> } }> = [];
  const server = await startTestRelay(async (req, body) => {
    if (req.url === "/.well-known/delegatus-relay.json") return { body: cloneMethodDescriptor(server.origin) };
    if (req.url!.includes("include=chats")) return { body: { targets: [{ target_id: "first", name: "Fixture clone", active: true, chats: [] }] } };
    const decoded = await decodeCloneMultipart(req.headers, body as Buffer);
    requests.push(decoded.input as typeof requests[number]);
    return { body: cloneReceipt(100 + requests.length) };
  });
  try {
    const relay = { ...pairing, origin: server.origin, api_base: `${server.origin}/api/relay/v1`, features: ["clone_send_methods"] };
    updateRelayStore(s => ({ ...s, relays: [{ ...pairing, api_base: relay.api_base }] }));
    const clones = new CloneDirectory({ file: path.join(directory, "clone-directory.json"), relays: () => [relay], now: () => now, origin: server.origin });
    await connected(undefined, { route: (chat, options) => clones.route(chat, options), peek: chat => clones.peek(chat),
      valid: (route, chat) => clones.valid(route, chat),
      invalidate: (route, kind) => clones.invalidate(route, kind),
      send: (route, input, options) => sendAsClone(route.relay, route.targetId, input, { ...options, now: () => now, sleep: async delay => { now += delay; } }) });
    expect((await postPrototypeReviewToTelegram(round))?.state).toBe("sent");
    for (const request of requests) expect(request).not.toHaveProperty("publication_kind");
    expect(requests.every(request => request.rich_message.media.length <= 10)).toBe(true);
    for (const { rich_message } of requests.slice(1)) {
      const blocks = rich_message.markdown.split("\n\n---\n\n");
      expect(blocks[0]).toContain("Кадри прототипу");
      expect(blocks.at(-1)).toContain("Дайте текстову відповідь");
      const variants = new Set(rich_message.media.map(media => media.id.split("f")[0]));
      expect(blocks.slice(1, -1)).toHaveLength(variants.size);
      for (const block of blocks.slice(1, -1)) expect(block).toStartWith("<tg-slideshow>");
    }
    expect(requests.flatMap(request => request.rich_message.media.map(media => media.id)))
      .toEqual([...Array.from({ length: 26 }, (_, i) => `v1f${i + 1}`), ...Array.from({ length: 24 }, (_, i) => `v2f${i + 1}`)]);
  } finally { await server.close(); }
});

test.each([1, 4])("separates the header, %i questions and closing instructions", count => {
  const round = telegramRound();
  round.variants = [];
  round.questions = Array.from({ length: count }, (_, index) => ({
    id: `question-${index}`, text: `Choice ${index + 1}?`, options: [{ label: "Yes" }, { label: "No" }],
  }));
  const message = renderPrototypeTelegram(round, []);
  for (const blocks of [message.markdown.split("\n\n---\n\n"), message.plainText!.split("\n\n────────\n\n")]) {
    expect(blocks).toHaveLength(count + 2);
    expect(blocks[0]).toContain("Проєкт");
    round.questions.forEach((_, index) => {
      expect(blocks[index + 1]).toContain(`Питання ${index + 1}/${count}`);
      expect(blocks[index + 1]).toContain("b) No");
    });
    expect(blocks.at(-1)).toContain("Повне рев’ю у Delegatus");
    expect(blocks.at(-1)).toContain("Дайте текстову відповідь");
  }
});

test.each(["unavailable", "text-only", "text-only-malformed-cooldown", "uncertain"] as const)("owner review uses clone text when the descriptor is %s", async mode => {
  const round = telegramRound(`clone-text-${mode}`);
  const directory = await fs.mkdtemp(path.join(process.env.TMPDIR!, "review-clone-text-")); roots.push(directory);
  if (mode === "text-only") {
    const bytes = await sharp({ create: { width: 40, height: 40, channels: 3, background: "white" } }).png().toBuffer();
    const image = { id: createHash("sha256").update(bytes).digest("hex"), mime: "image/png" as const, bytes: bytes.length };
    const media = roundDirectory(round.id);
    await fs.mkdir(media, { recursive: true }); roots.push(media);
    await fs.writeFile(storedMediaPath(await fs.realpath(prototypeRoot()), round.id, image), bytes);
    round.variants[0]!.frames = [{ image, caption: "Preview" }];
  } else {
    round.variants = [];
  }
  round.questions![0]!.text = "Review ✓ ".repeat(600);
  saveTasks([telegramTask([round])]);

  const pairing = destinationRelay();
  const requests: Array<{ text?: string; method?: string; publication_kind?: "form"; chat_id: number; rich_message?: unknown }> = [];
  const wire: Buffer[] = [];
  let now = cloneMethodsNow;
  let recovered = false;
  let store!: TelegramBotStore;
  const server = await startTestRelay((req, body, raw) => {
    if (req.url === "/.well-known/delegatus-relay.json") {
      if (!recovered && mode === "unavailable") return { status: 503 };
      const limits = cloneMethodLimits();
      if (!recovered) limits.methods = ["sendMessage"];
      const descriptor = cloneMethodDescriptor(server.origin, limits);
      return { body: { ...descriptor, features: recovered ? descriptor.features : [...descriptor.features, "relay_publication_kind"] } };
    }
    if (req.url!.includes("include=chats")) return { body: { targets: [{ target_id: "first", name: "Fixture clone", active: true, chats: [] }] } };
    expect(req.url).toBe("/api/relay/v1/targets/first/send");
    const request = body as typeof requests[number];
    requests.push(request);
    wire.push(raw!);
    if (request.text) expect(JSON.parse(store.sendRow("prototype-review", round.id)!.resumePlan!))
      .toMatchObject({ method: "sendMessage", text: request.text, marked: request.publication_kind === "form" });
    if (mode === "uncertain") return { status: 409, body: { error: { code: "send_uncertain", key_state: "uncertain" } } };
    if (mode === "text-only-malformed-cooldown" && requests.length === 1)
      return { status: 400, body: { error: { code: "malformed", key_state: "unused" } } };
    if (mode === "text-only-malformed-cooldown" && requests.length === 2
      || mode !== "text-only-malformed-cooldown" && requests.length === 1)
      return { status: 429, body: { error: { code: "rate_limited", key_state: "unused", retry_after_s: 2 } } };
    return { body: cloneReceipt(mode === "text-only-malformed-cooldown"
      ? requests.length === 3 ? 102 : 103 : requests.length === 2 ? 101 : 102) };
  });
  try {
    const relay = { ...pairing, origin: server.origin, api_base: `${server.origin}/api/relay/v1` };
    updateRelayStore(s => ({ ...s, relays: [{ ...pairing, api_base: relay.api_base }] }));
    const clones = new CloneDirectory({ file: path.join(directory, "clones.json"), relays: () => [relay], now: () => now, origin: server.origin });
    const fixture = await connected(undefined, { route: (chat, options) => clones.route(chat, options), peek: chat => clones.peek(chat),
      supportsPublicationKind: route => clones.supportsPublicationKind(route),
      valid: (route, chat) => clones.valid(route, chat), invalidate: (route, kind) => clones.invalidate(route, kind),
      send: (route, input, options) => sendAsClone(route.relay, route.targetId, input, { ...options, now: () => now }) });
    store = fixture.store;
    expect(await postPrototypeReviewToTelegram(round)).toMatchObject(mode === "uncertain"
      ? { state: "uncertain", reason: "send_uncertain" } : { state: "failed", reason: "rate_limited" });
    const first = requests[0]!;
    expect(first.chat_id).toBe(Number(pairing.owner.id));
    expect(first.text).toContain(prototypeTelegramLink(round));
    expect(first.text).toContain(prototypeReference(round));
    expect(first.text!.length).toBeLessThanOrEqual(4096);
    expect(first.method).toBeUndefined();
    expect(first.rich_message).toBeUndefined();
    expect(first.publication_kind).toBe(mode === "unavailable" ? undefined : "form");

    recovered = true;
    now += 60_001;
    await mutatePrototypeRound(round.taskId, round.id, current => { current.title = "Updated during cooldown"; });
    if (mode === "uncertain") {
      expect(await postPrototypeReviewToTelegram(round, "another-key")).toMatchObject({ state: "uncertain", key: round.id });
      expect(requests).toHaveLength(1);
    } else {
      expect(await postPrototypeReviewToTelegram(round, "another-key")).toMatchObject({ state: "sent", key: round.id });
      expect(await postPrototypeReviewToTelegram(round)).toMatchObject({ state: "sent" });
      if (mode === "text-only-malformed-cooldown") {
        expect(requests[1]).not.toHaveProperty("publication_kind");
        expect(requests[2]).toEqual(requests[1]);
        expect(wire[2]).toEqual(wire[1]);
      } else expect(wire).toEqual([wire[0]!, wire[0]!]);
      expect(store.sendRow("prototype-review", round.id)?.messageIds).toEqual([mode === "text-only-malformed-cooldown" ? 102 : 101]);
      expect(await fixture.service.sendOwnerReview({ clientRequestId: "new-rich-review", message: { markdown: "Review", images: [] } }))
        .toMatchObject({ messageIds: [mode === "text-only-malformed-cooldown" ? 103 : 102] });
      expect(requests[mode === "text-only-malformed-cooldown" ? 3 : 2]).toMatchObject({ method: "sendRichMessage", rich_message: { markdown: "Review" } });
    }
    expect(fixture.transport.callsOf("sendMessage")).toHaveLength(0);
    expect(fixture.transport.callsOf("sendRichMessage")).toHaveLength(0);
  } finally { await server.close(); }
});

test("a rich-advertising clone without photo admission sends the bounded review link as text", async () => {
  const round = telegramRound("rich-advertised-without-photo");
  const directory = roundDirectory(round.id); await fs.mkdir(directory, { recursive: true }); roots.push(directory);
  const bytes = await sharp({ create: { width: 40, height: 40, channels: 3, background: "white" } }).png().toBuffer();
  const image = { id: createHash("sha256").update(bytes).digest("hex"), mime: "image/png" as const, bytes: bytes.length };
  await fs.writeFile(storedMediaPath(await fs.realpath(prototypeRoot()), round.id, image), bytes);
  round.variants[0]!.frames = [{ image, caption: "Preview frame" }];
  saveTasks([telegramTask([round])]);
  const pairing = destinationRelay(); const now = cloneMethodsNow;
  const requests: Array<Record<string, unknown>> = [];
  const server = await startTestRelay(async (req, body) => {
    if (req.url === "/.well-known/delegatus-relay.json") {
      const limits = cloneMethodLimits(); delete limits.files.photo;
      return { body: cloneMethodDescriptor(server.origin, limits) };
    }
    if (req.url!.includes("include=chats")) return { body: { targets: [{ target_id: "first", name: "Fixture clone", active: true, chats: [] }] } };
    requests.push(body as Record<string, unknown>);
    return { body: cloneReceipt(101) };
  });
  try {
    const relay = { ...pairing, origin: server.origin, api_base: `${server.origin}/api/relay/v1`, features: ["clone_send_methods"] };
    updateRelayStore(s => ({ ...s, relays: [{ ...pairing, api_base: relay.api_base }] }));
    const clones = new CloneDirectory({ file: path.join(directory, "clone-directory.json"), relays: () => [relay], now: () => now, origin: server.origin });
    const fixture = await connected(undefined, { route: (chat, options) => clones.route(chat, options), peek: chat => clones.peek(chat),
      supportsPublicationKind: route => clones.supportsPublicationKind(route), valid: (route, chat) => clones.valid(route, chat),
      invalidate: (route, kind) => clones.invalidate(route, kind),
      send: (route, input, options) => sendAsClone(route.relay, route.targetId, input, { ...options, now: () => now }) });
    expect(await postPrototypeReviewToTelegram(round)).toMatchObject({ state: "sent" });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ chat_id: Number(pairing.owner.id) });
    expect(requests[0]!.text).toContain(prototypeTelegramLink(round));
    expect(requests[0]!.text).toContain(prototypeReference(round));
    expect(String(requests[0]!.text).length).toBeLessThanOrEqual(4096);
    expect(requests[0]).not.toHaveProperty("rich_message");
    expect(requests[0]).not.toHaveProperty("publication_kind");
    expect(fixture.transport.callsOf("sendMessage")).toHaveLength(0);
    expect(fixture.transport.callsOf("sendRichMessage")).toHaveLength(0);
  } finally { await server.close(); }
});

test.each(["clone_files_unsupported", "toString"] as const)("review records a validated cross-bundle refusal code (%s)", async code => {
  const round = telegramRound(`foreign-refusal-${code}`);
  saveTasks([telegramTask([round])]);
  const { service } = await connected();
  const foreign = Object.assign(new Error("Fixture refusal"), { name: "TelegramBotError", code, retryable: false, extra: {} });
  const send = spyOn(service, "sendOwnerReview").mockRejectedValue(foreign);
  try {
    expect(await postPrototypeReviewToTelegram(round)).toMatchObject({ state: "failed",
      reason: code === "toString" ? "unavailable" : code });
  } finally { send.mockRestore(); }
});

test("rich rendering labels slides, recommendations and bounded copy buttons and escapes input", () => {
  const round = telegramRound(); round.title = 'Layout <tg-button type="url">';
  round.questions![0]!.options[1]!.label = "Second | option <script>";
  round.variants[0]!.description = "A complete description with all words preserved ".repeat(5).trim();
  const rendered = renderPrototypeTelegram(round, [
    { id: "v1f1", variantNumber: 1, caption: "1 · Compact", blob: new Blob() },
    { id: "v2f1", variantNumber: 2, caption: "2 · Spacious", blob: new Blob() },
    { id: "v1f2", variantNumber: 1, caption: "1 · Detail", blob: new Blob() },
  ], "Task");
  expect(rendered.markdown).toContain('<tg-slideshow>\n![](tg://photo?id=v1f1 "1 · Compact")');
  const carousels = [...rendered.markdown.matchAll(/<tg-slideshow>([\s\S]*?)<\/tg-slideshow>/g)].map(match => match[1]!);
  expect(carousels).toHaveLength(2);
  expect(carousels[0]).toContain("v1f2");
  expect(carousels[0]).not.toContain("v2f1");
  expect(carousels[1]).toContain("v2f1");
  expect(carousels[1]).not.toContain("v1f");
  expect(rendered.markdown).toContain(`**1 · Choice 1**\n\n${round.variants[0]!.description}`);
  expect(rendered.markdown).toContain('<p><b>Питання 1/3');
  expect(rendered.markdown).toContain("<br>a) ");
  expect(rendered.markdown).toContain(" ✅<br>b)");
  expect(rendered.markdown).not.toContain("|:--");
  expect(rendered.markdown).not.toContain("## Питання");
  expect(rendered.markdown).toContain("+ Інше — у коментарі");
  expect(rendered.markdown).toContain("Скопіювати рекомендовані");
  expect(rendered.markdown).toContain("відповідь своїми словами");
  expect(rendered.plainText).toContain("Застереження теж збережуться");
  expect(rendered.markdown.match(/type="copy_text"/g)).toHaveLength(4);
  expect(rendered.markdown).toContain("1a 2a 3a");
  expect(rendered.markdown).not.toContain("<script>");
  expect(rendered.markdown).toContain("Second | option &lt;script&gt;");
  delete round.questions;
  expect(renderPrototypeTelegram(round, []).markdown).not.toContain("Скопіювати рекомендовані");
  round.variants = Array.from({ length: 9 }, (_, i) => ({ ...round.variants[0]!, number: i + 1 }));
  expect(renderPrototypeTelegram(round, []).markdown.match(/<tg-button-row/g)).toHaveLength(2);
});

test("a form shows its pull request and the checked revision in every rendering", () => {
  const round = telegramRound("form-subject");
  const pr = { number: 27, url: "https://github.com/example/orchard/pull/27", state: null };
  const reference = { taskId: round.taskId, pipelineId: null, pr, link: null, revision: "fd".repeat(20) };
  const commit = `${pr.url}/commits/${reference.revision}`;
  for (const rendered of [renderPrototypeTelegram(round, [], "Task", false, reference), renderPrototypeTelegramSummary(round, [], "Task", reference)]) {
    for (const text of [rendered.markdown, rendered.plainText ?? ""]) {
      expect(text).toContain(pr.url);
      expect(text).toContain(commit);
      // The reference the reply is routed by keeps the second line.
      expect(text.split("\n")[1]).toBe(prototypeReference(round));
    }
  }
  const unreviewed = renderPrototypeTelegram(round, [], "Task", false, { ...reference, revision: null });
  expect(unreviewed.markdown).toContain(pr.url);
  expect(unreviewed.markdown).not.toContain("/commits/");
  const pageOnly = renderPrototypeTelegram(round, [], "Task", false, { ...reference, pr: null, revision: null, link: prototypeTelegramLink(round) });
  expect(pageOnly.markdown).toContain(prototypeTelegramLink(round));
  expect(pageOnly.markdown).not.toContain("github.com");
});

test("a published form finds the pull request of its task by itself", async () => {
  const { store, transport } = await connected();
  transport.handlers.getChat = () => ok({ id: 41, type: "private", first_name: "Owner" });
  const round = telegramRound("form-subject-sent");
  round.variants = [];
  saveTasks([{ ...telegramTask([round]), workLinks: [{ repository: "example/orchard", number: 27, kind: "pr", addedAt: round.createdAt, addedBy: "operator" }] }]);
  updateRelayStore(s => ({ ...s, relays: [destinationRelay()] }));
  transport.script("sendRichMessage", ok({ message_id: 10, date: 1 }));
  expect(await postPrototypeReviewToTelegram(round)).toMatchObject({ state: "sent" });
  expect(JSON.stringify(transport.callsOf("sendRichMessage")[0]!.params)).toContain("https://github.com/example/orchard/pull/27");
  expect(store.sendRow("prototype-review", round.id)?.state).toBe("sent");
});

describe("a rate-limited form whose subject changes before the resend", () => {
  const github = "https://github.com/example/orchard/pull";
  const link = (number: number) => ({ repository: "example/orchard", number, kind: "pr" as const, addedAt: "2026-10-11T12:00:00Z", addedBy: "operator" as const });
  async function refusedForm(key: string, before: number[]) {
    const { store, transport } = await connected();
    transport.handlers.getChat = () => ok({ id: 41, type: "private", first_name: "Owner" });
    const round = { ...telegramRound(key), variants: [] };
    saveTasks([{ ...telegramTask([round]), workLinks: before.map(link) }]);
    updateRelayStore(s => ({ ...s, relays: [destinationRelay()] }));
    transport.script("sendRichMessage", refused(429, "Too Many Requests"), ok({ message_id: 10, date: 1 }));
    expect(await postPrototypeReviewToTelegram(round)).toMatchObject({ state: "failed", reason: "rate_limited" });
    const change = (numbers: number[]) => saveTasks(loadTasks().map(task => ({ ...task, workLinks: numbers.map(link) })));
    const held = () => findPrototypeRound(round.taskId, round.id)!;
    const sent = () => transport.callsOf("sendRichMessage").map(call => JSON.stringify(call.params.rich_message));
    return { store, round, change, held, sent };
  }

  test.each([["gains one", [], [27]], ["moves to another", [27], [31]]] as const)("sends the first message when its task %s", async (_name, before, after) => {
    const { store, round, change, held, sent } = await refusedForm("subject-retry", [...before]);
    change([...after]);
    expect(await postPrototypeReviewToTelegram(held(), `${round.id}:resend:again`)).toMatchObject({ state: "sent", key: round.id });
    expect(sent()).toHaveLength(2);
    expect(sent()[1]).toBe(sent()[0]!);
    expect(sent()[1]!.includes(`${github}/27`)).toBe(before.length > 0);
    expect(sent()[1]).not.toContain(`${github}/31`);
    expect(store.sendRow("prototype-review", round.id)?.state).toBe("sent");
    expect(held().telegramPost).not.toHaveProperty("subject");
  });

  test("a stopped process resumes the first message", async () => {
    const { round, change, held, sent } = await refusedForm("subject-stopped", []);
    // The process stopped after the refusal reached the journal and before it reached the form.
    mutatePrototypeRound(round.taskId, round.id, item => {
      const { key, at, subject } = item.telegramPost!;
      item.telegramPost = { key, state: "pending", at, subject };
    });
    change([27]);
    expect(await postPrototypeReviewToTelegram(held(), round.id)).toMatchObject({ state: "sent", key: round.id });
    expect(sent()[1]).toBe(sent()[0]!);
  });

  test("a form refused before subjects were stored resends without one", async () => {
    const { round, change, held, sent } = await refusedForm("subject-legacy", []);
    mutatePrototypeRound(round.taskId, round.id, item => { delete item.telegramPost!.subject; });
    change([27]);
    expect(await postPrototypeReviewToTelegram(held(), `${round.id}:resend:again`)).toMatchObject({ state: "sent", key: round.id });
    expect(sent()[1]).toBe(sent()[0]!);
  });

  test("the stored subject stays out of what readers get", async () => {
    const { held } = await refusedForm("subject-private", [27]);
    expect(held().telegramPost!.subject).toMatchObject({ pr: { number: 27 }, revision: null });
    expect(safeTelegramPost(held().telegramPost)).not.toHaveProperty("subject");
  });
});

test("stored media honors 50 slides, variant coverage, WebP, invalid dimensions and unavailable copies", async () => {
  const round = telegramRound();
  const directory = roundDirectory(round.id); await fs.mkdir(directory, { recursive: true }); roots.push(directory);
  const bytes = await sharp({ create: { width: 40, height: 40, channels: 3, background: "white" } }).webp().toBuffer();
  const image = { id: createHash("sha256").update(bytes).digest("hex"), mime: "image/webp" as const, bytes: bytes.length };
  await fs.writeFile(storedMediaPath(await fs.realpath(prototypeRoot()), round.id, image), bytes);
  for (const variant of round.variants) variant.frames = Array.from({ length: 25 }, (_, i) => ({ image, caption: `Frame ${i}` }));
  const read = spyOn(fs, "readFile");
  let slides;
  try {
    slides = await prototypeSlides(round);
    expect(read).toHaveBeenCalledTimes(50);
  } finally { read.mockRestore(); }
  expect(slides).toHaveLength(50);
  expect(slides.slice(0, 3).map(s => s.id)).toEqual(["v1f1", "v1f2", "v1f3"]);
  expect(slides[0]!.blob.type).toBe("image/webp");
  const wide = await sharp({ create: { width: 100, height: 1, channels: 3, background: "white" } }).png().toBuffer();
  const invalid = { id: createHash("sha256").update(wide).digest("hex"), mime: "image/png" as const, bytes: wide.length };
  await fs.writeFile(storedMediaPath(await fs.realpath(prototypeRoot()), round.id, invalid), wide);
  round.variants[0]!.frames.unshift({ image: invalid, caption: "Invalid" });
  expect((await prototypeSlides(round))[0]!.id).toBe("v1f2");
  round.mediaRemovedAt = round.createdAt; expect(await prototypeSlides(round)).toEqual([]);
});

test("one rich send per round, multipart photo objects, topic, receipt and replay", async () => {
  const { service, transport, store } = await connected();
  const round = telegramRound();
  const message = renderPrototypeTelegram(round, [{ id: "v1f1", variantNumber: 1, caption: "1 · Compact", blob: new Blob(["frame"], { type: "image/webp" }) }]);
  transport.script("sendRichMessage", ok({ message_id: 10, date: 1 }));
  const input = { chat: "reports", topicId: 7, clientRequestId: round.id, message };
  expect(await service.sendRichMessage(input)).toMatchObject({ alreadySent: false, messageIds: [10], parts: 1 });
  expect(await service.sendRichMessage(input)).toMatchObject({ alreadySent: true, messageIds: [10] });
  expect(transport.callsOf("sendRichMessage")).toHaveLength(1);
  expect(transport.callsOf("sendRichMessage")[0]!.params).toMatchObject({ message_thread_id: 7, rich_message: {
    media: [{ id: "v1f1", media: { type: "photo", media: "attach://v1f1" } }] } });
  expect(store.sendRow("prototype-review", round.id)?.state).toBe("sent");
  const upload = createBotApiTransport(fakeBotToken(), async (_url, init) => {
    const form = init.body as FormData;
    expect((form.get("v1f1") as File).name).toBe("v1f1.webp");
    expect(JSON.parse(form.get("rich_message") as string).media[0].media.type).toBe("photo");
    return Response.json({ ok: true, result: { message_id: 11, date: 1 } });
  });
  expect((await upload.call("sendRichMessage", transport.callsOf("sendRichMessage")[0]!.params)).ok).toBe(true);
});

test("only definite media errors resend without slides; uncertain sends and malformed receipts retain their claim", async () => {
  const { service, transport, store } = await connected();
  const round = telegramRound();
  const input = { chat: "reports", clientRequestId: round.id, message: renderPrototypeTelegram(round,
    [{ id: "v1f1", variantNumber: 1, caption: "1 · Compact", blob: new Blob(["frame"]) }]), fallbackMarkdown: renderPrototypeTelegram(round, []).markdown };
  transport.script("sendRichMessage", refused(400, "invalid photo dimensions"), ok({ message_id: 10, date: 1 }));
  await service.sendRichMessage(input);
  expect(transport.callsOf("sendRichMessage")).toHaveLength(2);
  expect(transport.callsOf("sendRichMessage")[1]!.params.rich_message).toEqual({ markdown: input.fallbackMarkdown });
  for (const [i, result] of [unreachable("timed_out"), unreachable(), ok({})].entries()) {
    const key = `uncertain-${i}`;
    transport.script("sendRichMessage", result);
    await expect(service.sendRichMessage({ ...input, clientRequestId: key })).rejects.toMatchObject({ code: "send_uncertain" });
    await expect(service.sendRichMessage({ ...input, clientRequestId: key })).rejects.toMatchObject({ code: "send_uncertain" });
    expect(store.sendRow("prototype-review", key)?.state).toBe("pending");
  }
  expect(transport.callsOf("sendRichMessage")).toHaveLength(5);
});

test("publication posts to the paired owner's private chat once and an unpaired install posts nothing", async () => {
  const { transport } = await connected();
  updateRelayStore(s => ({ ...s, relays: [destinationRelay()] }));
  transport.handlers.getChat = () => ok({ id: 41, type: "private", first_name: "Owner" });
  saveTasks([telegramTask([])]);
  transport.script("sendRichMessage", ok({ message_id: 10, date: 1 }));
  const publish = (key = "publication") => publishPOST(new NextRequest("http://localhost/api/prototype-reviews", { method: "POST", headers: { host: "localhost" },
    body: JSON.stringify({ clientRequestId: key, taskId: "task-prototype", title: "Review", questions: telegramRound().questions }) }));
  expect((await publish()).status).toBe(200);
  for (let n = 0; n < 100 && !transport.callsOf("sendRichMessage").length; n++) await Bun.sleep(10);
  expect((await publish()).status).toBe(200);
  await Bun.sleep(30);
  expect(transport.callsOf("sendRichMessage")).toHaveLength(1);
  expect(transport.callsOf("sendRichMessage")[0]!.params.chat_id).toBe(41);
  transport.script("sendRichMessage", ok({ message_id: 11, date: 2 }));
  expect((await publish("next-publication")).status).toBe(200);
  for (let n = 0; n < 100 && transport.callsOf("sendRichMessage").length < 2; n++) await Bun.sleep(10);
  expect((await publish("next-publication")).status).toBe(200);
  await Bun.sleep(30);
  expect(transport.callsOf("sendRichMessage")).toHaveLength(2);
  updateRelayStore(s => ({ ...s, relays: [] }));
  await postPrototypeReviewToTelegram(telegramRound("no-destination"));
  expect(transport.callsOf("sendRichMessage")).toHaveLength(2);
});

test("publication budgets escaped Unicode and keeps every full question and distinct option", async () => {
  const { transport } = await connected();
  updateRelayStore(s => ({ ...s, relays: [destinationRelay()] }));
  transport.handlers.getChat = () => ok({ id: 41, type: "private", first_name: "Owner" });
  saveTasks([telegramTask([])]);
  transport.script("sendRichMessage", ok({ message_id: 12, date: 3 }));
  const questions = Array.from({ length: 7 }, (_, i) => ({
    id: `question-${i + 1}`,
    text: `${i + 1}. ${"&".repeat(270)} Keep this full sentence?`,
    options: Array.from({ length: 6 }, (_, j) => ({ label: `${j}` + "&&🪴".repeat(39), recommended: j === 0 })),
  }));
  const response = await publishPOST(new NextRequest("http://localhost/api/prototype-reviews", { method: "POST", headers: { host: "localhost" },
    body: JSON.stringify({ clientRequestId: "long-questionnaire", taskId: "task-prototype", title: "T".repeat(120), variants: [], questions }) }));
  expect(response.status).toBe(200);
  for (let n = 0; n < 100 && !transport.callsOf("sendRichMessage").length; n++) await Bun.sleep(10);
  const sends = transport.callsOf("sendRichMessage");
  expect(sends).toHaveLength(1);
  const rich = sends[0]!.params.rich_message as { markdown: string };
  expect(Buffer.byteLength(rich.markdown)).toBeLessThanOrEqual(32_768);
  const rendered = decodeHTML(rich.markdown);
  for (const [i, question] of questions.entries()) {
    expect(rendered).toContain(`Питання ${i + 1}/7 · ${question.text}</b>`);
    for (const [j, option] of question.options.entries()) {
      expect(rendered).toContain(`${String.fromCharCode(97 + j)}) ${j}&&`);
    }
  }
  expect(rendered).not.toContain("\uFFFD");
  expect(rich.markdown).toContain("Скопіювати рекомендовані");
  expect(rich.markdown).toContain("type=\"copy_text\"");
});

test("bounded media previews and the definite-limit fallback preserve full questions", () => {
  const round = telegramRound("long-media");
  round.title = '"'.repeat(120);
  round.questions = Array.from({ length: 7 }, (_, i) => ({
    id: `question-${i + 1}`, text: "&".repeat(299) + "?",
    options: Array.from({ length: 6 }, (_, j) => ({ label: `${j}${"&".repeat(119)}`, recommended: j === 0 })),
  }));
  round.variants = Array.from({ length: 9 }, (_, n) => ({
    number: n + 1, name: "🪴".repeat(60), description: "🪴".repeat(300), frames: [], videos: [],
  }));
  const slides = Array.from({ length: 50 }, (_, n) => ({
    id: `frame-${n + 1}`, variantNumber: n % 9 + 1, caption: "🪴".repeat(264), blob: new Blob(),
  }));
  for (const payload of [renderPrototypeTelegram(round, slides), renderPrototypeTelegramSummary(round, slides)]) {
    expect(Buffer.byteLength(payload.markdown)).toBeLessThanOrEqual(32_768);
    const blocks = payload.markdown.split("\n\n---\n\n");
    expect(blocks).toHaveLength(1 + 7 + 9 + 1);
    round.variants.forEach((variant, index) => expect(blocks[8 + index]).toStartWith(`**${variant.number} · `));
    expect(payload.images.length).toBeLessThanOrEqual(9);
    expect(payload.plainText!.match(/&{299}\?/g)).toHaveLength(7);
    for (const [index, option] of round.questions![0]!.options.entries()) {
      expect(decodeHTML(payload.markdown)).toContain(`${String.fromCharCode(97 + index)}) ${option.label[0]}&&`);
    }
    expect(payload.markdown).toContain("Скопіювати рекомендовані");
    expect(payload.markdown).toContain("Повне рев’ю у Delegatus");
    expect(payload.markdown).toContain("Варіант 9");
  }
});

test("normal and limit-fallback renders keep shared-prefix choices distinguishable", () => {
  const round = telegramRound("shared-prefix-options");
  round.questions = Array.from({ length: 7 }, (_, i) => ({
    id: `question-${i + 1}`, text: `${i + 1}. ${"Question detail ".repeat(16)}?`,
    options: Array.from({ length: 6 }, (_, j) => ({
      label: `${"Shared opening phrase ".repeat(12)}unique ending ${String.fromCharCode(97 + j)}`,
      recommended: j === 0,
    })),
  }));
  round.variants = Array.from({ length: 9 }, (_, i) => ({
    number: i + 1, name: `Variant ${i + 1}`, description: "Long variant details. ".repeat(180), frames: [], videos: [],
  }));
  const slides = Array.from({ length: 50 }, (_, i) => ({
    id: `slide-${i + 1}`, variantNumber: i % 9 + 1, caption: "Long slide caption. ".repeat(40), blob: new Blob(),
  }));
  for (const payload of [renderPrototypeTelegram(round, slides), renderPrototypeTelegramSummary(round, slides)]) {
    expect(Buffer.byteLength(payload.markdown)).toBeLessThanOrEqual(32_768);
    for (const [index, option] of round.questions![0]!.options.entries()) {
      const uniqueEnd = `unique ending ${String.fromCharCode(97 + index)}`;
      expect(payload.plainText).toContain(`${String.fromCharCode(97 + index)}) `);
      expect(payload.plainText).toContain(uniqueEnd);
      expect(decodeHTML(payload.markdown)).toContain(uniqueEnd);
    }
  }
});

test("the final compact fallback enforces the byte budget after a definite Telegram refusal", async () => {
  const round = telegramRound("maximal-fallback");
  round.questions = Array.from({ length: 7 }, (_, i) => ({
    id: `question-${i + 1}`, text: `${i + 1}. ${"&".repeat(299)}?`,
    options: Array.from({ length: 6 }, (_, j) => ({
      label: `${"&".repeat(55)}${String.fromCharCode(97 + j)}${"&".repeat(64)}`, recommended: j === 0,
    })),
  }));
  round.variants = Array.from({ length: 9 }, (_, i) => ({ number: i + 1, name: "Variant".repeat(20),
    description: "Description ".repeat(100), frames: [], videos: [] }));
  const { transport } = await connected();
  updateRelayStore(s => ({ ...s, relays: [destinationRelay()] }));
  transport.handlers.getChat = () => ok({ id: 41, type: "private", first_name: "Owner" });
  let attempts = 0;
  transport.handlers.sendRichMessage = () => ++attempts === 1
    ? refused(400, "rich_limit_exceeded") : ok({ message_id: 31, date: 7 });
  saveTasks([telegramTask([round])]);
  await postPrototypeReviewToTelegram(round);
  const sends = transport.callsOf("sendRichMessage");
  expect(sends).toHaveLength(2);
  const payload = sends[1]!.params.rich_message as { markdown: string };
  const rendered = decodeHTML(payload.markdown);
  expect(Buffer.byteLength(payload.markdown)).toBeLessThanOrEqual(32_768);
  for (const question of round.questions) expect(rendered).toContain(question.text);
  for (const letter of ["a", "b", "c", "d", "e", "f"]) expect(rendered).toContain(` · ${letter}`);
});

test("review copies screen private paths and known account labels before formatting", async () => {
  const round = telegramRound("private-content");
  round.project = `dir-${"d".repeat(32)}`;
  const directory = path.join(path.sep, "home", "fixture-operator", "private-fixture");
  const account = "Fixture account";
  const names = spyOn(claude, "claudeAccountsForPrivacy").mockReturnValue([{ id: "fixture-agent", label: account }]);
  try {
    await setProjectPresentation(round.project, { name: directory }, "operator");
    round.title = `Layout by ${account}`;
    round.questions![0]!.text = `Use ${directory} for previews?`;
    round.questions![0]!.options[0]!.label = `Use ${account}`;
    for (const payload of [renderPrototypeTelegram(round, [], directory), renderPrototypeTelegramSummary(round, [], directory)]) {
      expect(payload.markdown).toContain("Проєкт без назви");
      for (const text of [payload.markdown, payload.plainText!]) {
        expect(text).not.toContain(directory);
        expect(text).not.toContain(account);
        expect(text).toContain("for previews?");
      }
    }
    await setProjectPresentation(round.project, { name: "Planting & Design" }, "operator");
    expect(renderPrototypeTelegram(round, []).markdown).toContain("Проєкт: <b>Planting &amp; Design</b>");
  } finally { names.mockRestore(); }
});

test("Windows profile paths are wholly hidden and safe punctuated project names remain visible", async () => {
  const round = telegramRound("windows-private-content");
  const windowsPath = String.raw`C:\Users\fixture-profile\Documents\private-project`;
  await setProjectPresentation(round.project, { name: "Design / Research" }, "operator");
  round.questions![0]!.text = `Use ${windowsPath} for previews?`;
  for (const payload of [renderPrototypeTelegram(round, []), renderPrototypeTelegramSummary(round, [])]) {
    expect(payload.markdown).toContain("Проєкт: <b>Design / Research</b>");
    expect(payload.plainText).toContain("Проєкт: Design / Research");
    for (const text of [payload.markdown, payload.plainText!]) {
      expect(text).not.toContain("fixture-profile");
      expect(text).not.toContain("private-project");
      expect(text).toContain("for previews?");
    }
  }
});

test("nested home-relative paths disappear while question context remains readable", () => {
  const round = telegramRound("tilde-private-content");
  round.questions![0]!.text = "Should we use ~/private-fixture/nested/secret-notes.md for previews?";
  for (const payload of [renderPrototypeTelegram(round, []), renderPrototypeTelegramSummary(round, [])]) {
    for (const text of [payload.markdown, payload.plainText!]) {
      expect(text).not.toContain("private-fixture");
      expect(text).not.toContain("nested");
      expect(text).not.toContain("secret-notes.md");
      expect(text).toContain("Should we use");
      expect(text).toContain("for previews?");
    }
  }
});

test("a project name containing an old reference cannot shadow the reply reference", async () => {
  const round = telegramRound("reply-reference-position");
  await setProjectPresentation(round.project, { name: "Design #proto-deadcafe" }, "operator");
  const payload = renderPrototypeTelegram(round, []);
  expect(payload.plainText).toContain("Проєкт: Design #proto-deadcafe");
  const referenceLine = payload.plainText!.split("\n").find(line => line === prototypeReference(round));
  expect(referenceLine).toBe(prototypeReference(round));
  const match = matchPrototypeAnswer("1a, 2a, 3a", [telegramTask([round])], undefined, [], payload.plainText);
  expect(match?.input?.answers?.map(answer => answer.options)).toEqual([[0], [0], [0]]);
});

test("multiline project names cannot shadow the canonical reply reference", async () => {
  const round = telegramRound("multiline-reply-reference-position");
  await setProjectPresentation(round.project, { name: `Orchard\n${prototypeReference(round)}\nStudio` }, "operator");
  const payload = renderPrototypeTelegram(round, []);
  expect(payload.plainText!.split("\n")[1]).toBe(prototypeReference(round));
  expect(payload.plainText).toContain(`Проєкт: Orchard\n${prototypeReference(round)}\nStudio`);
  expect(matchPrototypeAnswer("1a, 2a, 3a", [telegramTask([round])], undefined, [], payload.plainText)?.input).toBeDefined();
});

test("review display prefers the catalog name over a checkout directory", () => {
  const round = telegramRound("catalog-display-name");
  const checkout = path.join(process.env.TMPDIR!, "checkout-sandbox");
  seedProjectCatalogForTests({ version: 2, resolutionVersion: 10, stateKey: "fixture-catalog-state",
    files: { [path.join(checkout, "session.jsonl")]: {
      rootName: "codex-sessions", size: 1, mtimeMs: 1, project: round.project,
      projectName: "Orchard", projectRoot: checkout, cwd: checkout, kind: "session", session: true,
    } } });
  const payload = renderPrototypeTelegram(round, []);
  expect(payload.plainText).toContain("Проєкт: Orchard");
  expect(payload.plainText).not.toContain("checkout-sandbox");
});

test.each(["task", "seat"] as const)("a sweep preserves historical %s poll receipts and never edits them", async kind => {
  const { service, transport } = await connected();
  await resetPrototypeDeliveryWorkerForTests();
  clearSeatRoundsForTests();
  const round = telegramRound(`historical-${kind}`);
  round.telegramPost = { key: round.id, state: "sent", at: round.createdAt };
  round.telegramPolls = { key: round.id, questions: [
    { questionId: "place", state: "sent", messageId: 11 },
    { questionId: "scope", state: "pending" },
    { questionId: "timing", state: "failed", reason: "rate_limited" },
  ] };
  if (kind === "seat") { round.taskId = null; saveTasks([]); insertSeatRound(round); }
  else saveTasks([telegramTask([round])]);
  try {
    const before = findPrototypeRound(round.taskId, round.id);
    transport.script("getUpdates", ok([{ update_id: 2, poll_answer: { poll_id: "fixture", user: { id: 41 }, option_ids: [1] } }]));
    await service.pollOnce(new AbortController().signal);
    await sweepPrototypeDeliveries(undefined, { force: true, rescan: true });
    expect(findPrototypeRound(round.taskId, round.id)).toEqual(before);
    expect(transport.callsOf("sendRichMessage")).toHaveLength(0);
    expect(telegramPostSignals(round.project, loadTasks(), loadSeatRounds(round.project))).toEqual([]);
  } finally { await resetPrototypeDeliveryWorkerForTests(); clearSeatRoundsForTests(); }
});

test.each(["form", "historical poll"] as const)("the paired owner can answer with text alone in reply to a %s", async parentKind => {
  const { transport, published } = await connected();
  const round = telegramRound(parentKind);
  if (parentKind === "form") await setProjectPresentation(round.project, { name: "Design #proto-deadcafe" }, "operator");
  if (parentKind === "historical poll") round.telegramPolls = { key: round.id, questions: [
    { questionId: "place", state: "sent", messageId: 11 },
  ] };
  saveTasks([telegramTask([round])]);
  let completions = 0;
  const relay = await startTestRelay(req => {
    if (req.url?.endsWith("/complete")) completions++;
    return { body: { status: "ok" } };
  });
  try {
    const paired = { ...destinationRelay(), api_base: `${relay.origin}/v1` };
    updateRelayStore(s => ({ ...s, relays: [paired] }));
    transport.handlers.getChat = () => ok({ id: 41, type: "private" });
    transport.script("sendRichMessage", ok({ message_id: 10, date: 1791724800 }));
    await postPrototypeReviewToTelegram(round);
    const reply = "1b, 2a, 3a";
    const parentText = parentKind === "form" ? published[0]! : `1. Where should this live? · ${prototypeReference(round)}`;
    if (parentKind === "form") {
      expect(parentText).toContain("Проєкт: Design #proto-deadcafe");
      expect(parentText.split("\n")).toContain(prototypeReference(round));
      expect(matchPrototypeAnswer(reply, [telegramTask([round])], undefined, [], parentText)?.input?.originalReply).toBe(reply);
    }
    const requestId = parentKind === "form" ? "owner-form-text-reply" : "owner-legacy-poll-text-reply";
    const request = requestSchema.parse({ ...sampleRequest, target_id: "first", request_id: requestId,
      answer: { max_chars: 4000, progress: "notes" },
      input: { ...sampleRequest.input,
        requester: { key: "owner", is_owner: true, is_admin: false, is_anonymous_admin: false, can_restrict_members: false, can_delete_messages: false },
        conversation: [
          { id: "posted", author: { key: "bot", name: "Clone", self: true }, sent_at: "2026-10-11T13:20:00Z", text: parentText, reply_to: null },
          { id: "reply", author: { key: "owner", name: "Owner", self: false }, sent_at: "2026-10-11T13:21:00Z", text: reply, reply_to: "posted" },
        ], respond_to: "reply",
      } });
    const result = await runClaimedRequest(paired, request, undefined, { command: "/missing-fixture-agent" });
    expect(result).toMatchObject({ outcome: "answered", answer: { text: expect.stringContaining("✅ Записав рішення") } });
    const saved = findPrototypeRound(round.taskId, round.id)!;
    expect(saved.decision?.originalReply).toBe(reply);
    expect(saved.decision?.answers?.map(answer => answer.options)).toEqual([[1], [0], [0]]);
    expect(saved.telegramPolls).toEqual(round.telegramPolls);
    await runClaimedRequest(paired, request, undefined, { command: "/missing-fixture-agent" });
    expect(findPrototypeRound(round.taskId, round.id)).toEqual(saved);
    expect(completions).toBe(1);
  } finally { await relay.close(); }
});

test("owner review sends nothing with no target, a paused relay or a changed destination during lookup", async () => {
  const { service, transport, store } = await connected();
  const input = { clientRequestId: "owner-review", message: renderPrototypeTelegram(telegramRound(), []) };
  for (const relay of [destinationRelay([]), { ...destinationRelay(), paused: true },
    destinationRelay([{ ...destinationRelay().targets[0]!, model: null }])]) {
    updateRelayStore(s => ({ ...s, relays: [relay] }));
    expect(await service.sendOwnerReview(input)).toBeNull();
  }
  expect(transport.callsOf("getChat")).toHaveLength(0);
  updateRelayStore(s => ({ ...s, relays: [destinationRelay()] }));
  transport.handlers.getChat = () => {
    updateRelayStore(s => ({ ...s, relays: [{ ...destinationRelay(), paused: true }] }));
    return ok({ id: 41, type: "private", first_name: "Owner" });
  };
  await expect(service.sendOwnerReview(input)).rejects.toMatchObject({ code: "chat_not_allowed" });
  expect(transport.callsOf("sendRichMessage")).toHaveLength(0);
  expect(store.chat("41")).toBeNull();
  updateRelayStore(s => ({ ...s, relays: [destinationRelay()] }));
  transport.handlers.getChat = () => ok({ id: 77, type: "private" });
  await expect(service.sendOwnerReview(input)).rejects.toMatchObject({ code: "chat_not_allowed" });
  expect(transport.callsOf("sendRichMessage")).toHaveLength(0);
});

test("rich sends follow chat migrations within the same journal claim", async () => {
  const { service, transport, store } = await connected();
  transport.script("sendRichMessage", refused(400, "migrated", { migrateToChatId: "-43" }), ok({ message_id: 10, date: 1 }));
  await service.sendRichMessage({ chat: "reports", clientRequestId: "migration", message: renderPrototypeTelegram(telegramRound(), []) });
  expect(transport.callsOf("sendRichMessage")[1]!.params.chat_id).toBe(-43);
  expect(store.sendRow("prototype-review", "migration")?.chatId).toBe("-43");
});

test("a failed automatic post is durable and readable, including a missing destination", async () => {
  const { transport } = await connected();
  updateRelayStore(s => ({ ...s, relays: [destinationRelay()] }));
  transport.handlers.getChat = () => ok({ id: 41, type: "private" });
  const round = telegramRound("failed-post"); saveTasks([telegramTask([round])]);
  transport.script("sendRichMessage", refused(403, "Forbidden"));
  await postPrototypeReviewToTelegram(round);
  const stored = loadTasks()[0]!.prototypeReviews![0]!;
  expect(stored).toMatchObject({ telegramPost: { state: "failed", reason: "forbidden" } });
  expect(readPrototypeReviews(loadTasks()[0]!).rounds[0]).toMatchObject({ telegramPost: { state: "failed", reason: "forbidden" } });
  expect(telegramPostSignals("project-a", loadTasks(), [])).toMatchObject([{ actionable: true, label: expect.stringContaining("forbidden") }]);
  expect(telegramPostSignals("project-b", loadTasks(), [])).toEqual([]);
  updateRelayStore(s => ({ ...s, relays: [] }));
  const absent = telegramRound("absent-destination"); saveTasks([telegramTask([absent])]);
  await postPrototypeReviewToTelegram(absent);
  expect(loadTasks()[0]!.prototypeReviews![0]!).toMatchObject({ telegramPost: { state: "failed", reason: "no_relay" } });
});

test("missing Telegram destinations never wake the seat, including repeated resends", async () => {
  await connected();
  updateRelayStore(s => ({ ...s, relays: [] }));
  const round = telegramRound("missing-destination-signals");
  saveTasks([telegramTask([round])]);
  await postPrototypeReviewToTelegram(round);
  expect(telegramPostSignals("project-a", loadTasks(), [])).toEqual([]);
  for (const clientRequestId of ["retry-one", "retry-two"]) {
    const response = await resendTelegramPOST(new NextRequest("http://localhost/api/prototype-reviews", {
      method: "POST", headers: { host: "localhost" },
      body: JSON.stringify({ taskId: round.taskId, reviewId: round.id, clientRequestId }),
    }));
    expect(response.status).toBe(200);
    expect((await response.json()).telegramPost).toMatchObject({ state: "failed", reason: "no_relay" });
    expect(telegramPostSignals("project-a", loadTasks(), [])).toEqual([]);
  }
});

test.each(["no_relay", "paused", "no_target", "not_configured", "invalid_owner"])(
  "Telegram destination configuration %s is not a per-form wake item", reason => {
    const round = telegramRound("configuration-signals");
    round.telegramPost = { state: "failed", reason, key: round.id, at: round.createdAt };
    expect(telegramPostSignals("project-a", [telegramTask([round])], [])).toEqual([]);
    expect(telegramPostSignals("project-a", [], [round])).toEqual([]);
  });

test("a 238-frame nine-variant round survives a definite Telegram size refusal as a rich summary with a link", async () => {
  const { transport } = await connected();
  updateRelayStore(s => ({ ...s, relays: [destinationRelay()] }));
  transport.handlers.getChat = () => ok({ id: 41, type: "private" });
  const round = telegramRound("large-round");
  const directory = roundDirectory(round.id); await fs.mkdir(directory, { recursive: true }); roots.push(directory);
  const bytes = await sharp({ create: { width: 40, height: 40, channels: 3, background: "white" } }).png().toBuffer();
  const image = { id: createHash("sha256").update(bytes).digest("hex"), mime: "image/png" as const, bytes: bytes.length };
  await fs.writeFile(storedMediaPath(await fs.realpath(prototypeRoot()), round.id, image), bytes);
  round.variants = Array.from({ length: 9 }, (_, i) => ({ number: i + 1, name: `Choice ${i + 1}`, description: "A detailed layout. ".repeat(20),
    frames: Array.from({ length: i < 4 ? 27 : 26 }, (_, j) => ({ image, caption: `Frame ${j + 1}` })), videos: [] }));
  saveTasks([telegramTask([round])]);
  transport.script("sendRichMessage", refused(400, "Bad Request: rich message text is too long"), ok({ message_id: 20, date: 4 }));
  await postPrototypeReviewToTelegram(round);
  expect(transport.callsOf("sendRichMessage")).toHaveLength(2);
  const initial = transport.callsOf("sendRichMessage")[0]!.params.rich_message as { markdown: string; media: unknown[] };
  expect(initial.media).toHaveLength(50);
  expect(initial.markdown).toContain("Кадри: 50/238");
  expect([...initial.markdown.matchAll(/tg:\/\/photo\?id=(v\d+f\d+)/g)].map(match => match[1]))
    .toEqual([...Array.from({ length: 27 }, (_, i) => `v1f${i + 1}`), ...Array.from({ length: 16 }, (_, i) => `v2f${i + 1}`),
      ...Array.from({ length: 7 }, (_, i) => `v${i + 3}f1`)]);
  const summary = transport.callsOf("sendRichMessage")[1]!.params.rich_message as { markdown: string; media: unknown[] };
  expect(summary.markdown.length).toBeLessThan(10000);
  expect(summary.markdown).toContain("http://localhost:");
  expect(summary.markdown).toContain("238");
  expect(summary.media).toHaveLength(9);
  expect(summary.markdown).toContain("Скопіювати рекомендовані");
  for (let n = 1; n <= 9; n++) expect(summary.markdown).toContain(`Варіант ${n}`);
  expect(loadTasks()[0]!.prototypeReviews![0]!).toMatchObject({ telegramPost: { state: "sent" } });
});

test("owner review admits new sends before transport and replays a confirmed receipt if publication metadata later fails", async () => {
  let unavailable = true;
  const { service, transport, store } = await connected(() => {
    if (unavailable) throw Error("fixture metadata unavailable");
    return null;
  });
  updateRelayStore(s => ({ ...s, relays: [destinationRelay()] }));
  transport.handlers.getChat = () => ok({ id: 41, type: "private" });
  const round = telegramRound("publication-metadata"); saveTasks([telegramTask([round])]);
  const input = { clientRequestId: round.id, message: renderPrototypeTelegram(round, []) };
  await expect(service.sendOwnerReview(input)).rejects.toThrow("fixture metadata unavailable");
  expect(transport.callsOf("sendRichMessage")).toHaveLength(0);
  expect(store.sendRow("prototype-review", round.id)).toMatchObject({ state: "failed", messageIds: [] });
  unavailable = false;
  transport.handlers.sendRichMessage = () => {
    unavailable = true;
    return ok({ message_id: 21, date: 5 });
  };
  expect(await service.sendOwnerReview(input)).toMatchObject({ alreadySent: false, messageIds: [21] });
  expect(await service.sendOwnerReview(input)).toMatchObject({ alreadySent: true, messageIds: [21] });
  expect(transport.callsOf("sendPoll")).toHaveLength(0);
  expect(transport.callsOf("sendRichMessage")).toHaveLength(1);
  expect(store.sendRow("prototype-review", round.id)?.state).toBe("sent");
});

test.each(["available", "refused"] as const)("a pending post after a lost completion replays its bot receipt with %s metadata; uncertain sends stay visible without another send", async metadata => {
  let unavailable = false;
  const { service, transport, store } = await connected(() => {
    if (unavailable) throw Error("fixture metadata unavailable");
    return null;
  });
  updateRelayStore(s => ({ ...s, relays: [destinationRelay()] }));
  transport.handlers.getChat = () => ok({ id: 41, type: "private" });
  const round = telegramRound("lost-completion"); saveTasks([telegramTask([round])]);
  transport.script("sendRichMessage", ok({ message_id: 21, date: 5 }));
  await postPrototypeReviewToTelegram(round);
  const receipt = store.sendRow("prototype-review", round.id)!;
  unavailable = metadata === "refused";
  mutatePrototypeRound(round.taskId, round.id, held => { held.telegramPost!.state = "pending"; });
  await sweepPrototypeDeliveries();
  expect(loadTasks()[0]!.prototypeReviews![0]!.telegramPost?.state).toBe("sent");
  expect(await service.sendOwnerReview({ clientRequestId: round.id, message: renderPrototypeTelegram(round, []) }))
    .toMatchObject({ alreadySent: true, messageIds: [21], sentAt: receipt.sentAt });
  expect(transport.callsOf("sendPoll")).toHaveLength(0);
  expect(store.sendRow("prototype-review", round.id)).toEqual(receipt);
  expect(transport.callsOf("sendRichMessage")).toHaveLength(1);
  updateRelayStore(s => ({ ...s, relays: [{ ...destinationRelay(), paused: true }] }));
  expect(await service.sendOwnerReview({ clientRequestId: round.id, message: renderPrototypeTelegram(round, []) }))
    .toMatchObject({ alreadySent: true, messageIds: [21] });
  updateRelayStore(s => ({ ...s, relays: [destinationRelay()] }));
  unavailable = false;
  const uncertain = telegramRound("uncertain-post"); saveTasks([telegramTask([uncertain])]);
  transport.script("sendRichMessage", unreachable("timed_out"));
  await postPrototypeReviewToTelegram(uncertain); await postPrototypeReviewToTelegram(uncertain);
  expect(transport.callsOf("sendRichMessage")).toHaveLength(2);
  expect(loadTasks()[0]!.prototypeReviews![0]!.telegramPost).toMatchObject({ state: "uncertain", reason: "send_uncertain" });
});

test("media and size refusals in either order reach a text summary without dangling photo references", async () => {
  const { service, transport, store } = await connected();
  const round = telegramRound();
  const slides = [{ id: "v1f1", variantNumber: 1, caption: "Preview", blob: new Blob(["frame"]) }];
  const mediaError = refused(400, "Bad Request: invalid photo dimensions");
  const sizeError = refused(400, "Bad Request: rich message text is too long");
  for (const [index, refusals] of [[mediaError, sizeError], [sizeError, mediaError]].entries()) {
    transport.script("sendRichMessage", ...refusals, ok({ message_id: 30 + index, date: 6 }));
    const key = `combined-refusals-${index}`;
    await service.sendRichMessage({ chat: "reports", topicId: 7, clientRequestId: key,
      message: renderPrototypeTelegram(round, slides), fallbackMarkdown: renderPrototypeTelegram(round, []).markdown,
      limitFallback: renderPrototypeTelegramSummary(round, slides) });
    const final = transport.callsOf("sendRichMessage").at(-1)!.params;
    expect(final.message_thread_id).toBe(7);
    expect(final.rich_message).not.toHaveProperty("media");
    expect((final.rich_message as { markdown: string }).markdown).not.toContain("tg://photo");
    expect((final.rich_message as { markdown: string }).markdown).toContain("Повне рев’ю у Delegatus");
    expect(store.sendRow("prototype-review", key)?.state).toBe("sent");
  }
  expect(transport.callsOf("sendRichMessage")).toHaveLength(6);
});

describe("a thrown post failure keeps its cause", () => {
  beforeEach(() => { saveTasks([]); clearSeatRoundsForTests(); updateRelayStore(s => ({ ...s, relays: [destinationRelay()] })); });
  function throwingService(error: unknown) {
    const factory = spyOn(bot, "telegramBotService").mockReturnValue({ sendOwnerReview: async () => { throw error; } } as never);
    restores.push(() => factory.mockRestore());
    // A slow disk logs its own timing line while the post reads its state.
    const warn = mock((..._args: unknown[]) => {});
    const spy = spyOn(console, "warn").mockImplementation((...args) => { if (!String(args[0]).startsWith("[blocking-wait]")) warn(...args); });
    restores.push(() => spy.mockRestore());
    return warn;
  }
  test("an uninspectable thrown value settles the receipt, and replay leaves it settled", async () => {
    const round = telegramRound("thrown-cause"); saveTasks([telegramTask([round])]);
    const failure = new Error();
    for (const prop of ["code", "constructor", "message", "name"]) {
      Object.defineProperty(failure, prop, { get() { throw new Error("private diagnostic"); } });
    }
    const warn = throwingService(failure);
    const post = await postPrototypeReviewToTelegram(round);
    const detail = "UnknownError[unavailable]: Telegram post failed unexpectedly";
    expect(post).toMatchObject({ state: "failed", reason: "unavailable", key: round.id, reasonDetail: detail });
    expect(loadTasks()[0]!.prototypeReviews![0]!.telegramPost).toEqual(post);
    expect(await postPrototypeReviewToTelegram(round)).toEqual(post);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("prototype Telegram post refused", "unavailable", detail);
    expect(telegramPostSignals("project-a", loadTasks(), [])).toMatchObject([{ id: `prototype-telegram:failure:${round.id}:${post!.failureId}`,
      label: expect.stringContaining(detail) }]);
  });
  test("an unbranded refusal with a throwing accessor settles as unavailable", async () => {
    const round = telegramRound("unbranded-accessor"); saveTasks([telegramTask([round])]);
    const failure = Object.assign(new Error("Fixture refusal"), {
      name: "TelegramBotError", code: "clone_files_unsupported", retryable: false,
    });
    let inspections = 0;
    Object.defineProperty(failure, "extra", { get() {
      inspections++;
      throw new Error("private accessor diagnostic");
    } });
    const warn = throwingService(failure);
    const post = await postPrototypeReviewToTelegram(round);
    const detail = "UnknownError[unavailable]: Telegram post failed unexpectedly";
    expect(inspections).toBe(1);
    expect(post).toMatchObject({ state: "failed", reason: "unavailable", key: round.id, reasonDetail: detail });
    expect(loadTasks()[0]!.prototypeReviews![0]!.telegramPost).toEqual(post);
    expect(await postPrototypeReviewToTelegram(round)).toEqual(post);
    expect(inspections).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("prototype Telegram post refused", "unavailable", detail);
  });
  test("an unbranded refusal with a changing code getter settles as unavailable", async () => {
    const round = telegramRound("unbranded-changing-code"); saveTasks([telegramTask([round])]);
    const failure = Object.assign(new Error("Fixture refusal"), {
      name: "TelegramBotError", retryable: false, extra: {},
    });
    let inspections = 0;
    Object.defineProperty(failure, "code", { get() {
      inspections++;
      return inspections <= 2 ? "clone_files_unsupported" : Object.create(null);
    } });
    const warn = throwingService(failure);
    const post = await postPrototypeReviewToTelegram(round);
    const detail = "UnknownError[unavailable]: Telegram post failed unexpectedly";
    expect(inspections).toBe(3);
    expect(post).toMatchObject({ state: "failed", reason: "unavailable", key: round.id, reasonDetail: detail });
    expect(loadTasks()[0]!.prototypeReviews![0]!.telegramPost).toEqual(post);
    expect(await postPrototypeReviewToTelegram(round)).toEqual(post);
    expect(inspections).toBe(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("prototype Telegram post refused", "unavailable", detail);
  });
  test.each([["forbidden", "failed"], ["rate_limited", "failed"], ["send_uncertain", "uncertain"]] as const)(
    "a %s refusal thrown by the other bundle copy of the bot service keeps its code", async (code, state) => {
      const copy: typeof import("@/lib/telegram/bot/errors") = await import(`${path.resolve(import.meta.dir, "../telegram/bot/errors.ts")}?bundle-copy`);
      expect(copy.TelegramBotError).not.toBe(bot.TelegramBotError);
      const round = { ...telegramRound(`copy-${code}`), taskId: null }; insertSeatRound(round);
      throwingService(new copy.TelegramBotError(code, "refused by the shared service"));
      expect(await postPrototypeReviewToTelegram(round)).toMatchObject({ state, reason: code,
        reasonDetail: expect.stringContaining(`TelegramBotError[${code}]:`) });
    });
});

describe("Telegram failure signals end with the operator's answer", () => {
  const SEAT = { kind: "manager", conversationId: "conversation_seat", role: "orchestrator" } as const;
  const decided = (): PrototypeDecision => ({ chosen: [1], comment: "", at: "2026-10-02T00:00:00.000Z",
    delivery: { state: "acknowledged", clientMessageId: "answer-1", conversationId: "conversation_seat", text: "Answer" } });
  const failedRound = (key: string, post: Partial<PrototypeTelegramPost> = {}): PrototypeReviewRound => {
    const round = { ...telegramRound(key), taskId: null };
    round.telegramPost = { key: round.id, state: "failed", at: "2026-10-01T00:00:00.000Z", reason: "unavailable", ...post };
    return round;
  };
  const telegramIds = (signals: ReturnType<typeof telegramPostSignals>) => signals.map(signal => signal.id).filter(id => id.startsWith("prototype-telegram:")).sort();
  const idOf = (round: PrototypeReviewRound) => `prototype-telegram:${round.id}:${round.telegramPost!.key}`;
  beforeEach(() => { saveTasks([]); clearSeatRoundsForTests(); });

  test.each(["failed", "uncertain"] as const)("a %s post of an answered round raises nothing while an open round still does", state => {
    const answered = failedRound("answered-seat", { state }); answered.decision = decided();
    const open = failedRound("open-seat", { state });
    const taskAnswered = { ...telegramRound("answered-task"), decision: decided(),
      telegramPost: { key: "task-key", state, at: "2026-10-01T00:00:00.000Z", reason: "unavailable" } satisfies PrototypeTelegramPost };
    expect(telegramIds(telegramPostSignals("project-a", [telegramTask([taskAnswered])], [answered, open]))).toEqual([idOf(open)]);
  });

  test("dismissing a round retires its failure and undoing the dismissal restores it", async () => {
    const round = failedRound("dismissed-form"); insertSeatRound(round);
    const raised = () => telegramIds(telegramPostSignals("project-a", [], loadSeatRounds("project-a")));
    expect(raised()).toEqual([idOf(round)]);
    await dismissAttention({ kind: "prototype", taskId: null, reviewId: round.id }, SEAT);
    expect(raised()).toEqual([]);
    await dismissAttention({ kind: "prototype", taskId: null, reviewId: round.id }, SEAT, { undo: true });
    expect(raised()).toEqual([idOf(round)]);
  });

  test("a shown failure is recorded on its round once and raised neither to that seat nor to its successor", () => {
    const storedProse = "private legacy text";
    const shownRound = failedRound("shown-form", { reasonDetail: storedProse }); const other = failedRound("other-form");
    insertSeatRound(shownRound); insertSeatRound(other);
    const seatA = { conversationId: "conversation_seat_a", seatEpoch: 3 };
    const seatB = { conversationId: "conversation_seat_b", seatEpoch: 4 };
    const versionOf = (recipient: typeof seatA) => (signal: { id: string; label: string }) => JSON.stringify([signal.id, signal.label, recipient]);
    const delivery = (recipient: typeof seatA, shown: string[] = []): TelegramPostSignalDelivery => ({ shown, versionOf: versionOf(recipient), recipient });
    const signals = (with_?: TelegramPostSignalDelivery) => telegramPostSignals("project-a", [], loadSeatRounds("project-a"), with_);
    const first = signals(delivery(seatA));
    expect(telegramIds(first)).toEqual([idOf(shownRound), idOf(other)].sort());
    const shownSignal = first.find(signal => signal.id === idOf(shownRound))!;
    expect(shownSignal.label).not.toContain(storedProse);
    const legacyTaskRound = { ...telegramRound("legacy-read"), taskId: "task-legacy-read", project: "project-a",
      telegramPost: { ...shownRound.telegramPost! } };
    const projected = readPrototypeReviews(telegramTask([legacyTaskRound])).rounds[0]!.telegramPost;
    expect(projected).toMatchObject({ state: "failed", reason: "unavailable", reasonDetail: "UnknownError[unavailable]: Telegram post failed unexpectedly" });
    expect(JSON.stringify(projected)).not.toContain(storedProse);
    const shown = [versionOf(seatA)({ ...shownSignal,
      label: shownSignal.label.replace("UnknownError[unavailable]: Telegram post failed unexpectedly", storedProse) })];
    expect(telegramIds(signals(delivery(seatA, shown)))).toEqual([idOf(other)]);
    expect(findPrototypeRound(null, shownRound.id)!.telegramPost).toMatchObject({ key: shownRound.id, state: "failed",
      seatNotified: { conversationId: seatA.conversationId, seatEpoch: 3, at: expect.any(String) } });
    expect(findPrototypeRound(null, other.id)!.telegramPost!.seatNotified).toBeUndefined();
    expect(telegramIds(signals(delivery(seatB)))).toEqual([idOf(other)]);
    expect(telegramIds(signals())).toEqual([idOf(other)]);
  });

  test("an acknowledgement that cannot be written keeps the failure raised", () => {
    const round = failedRound("unwritable-ack"); insertSeatRound(round);
    const recipient = { conversationId: "conversation_seat_a", seatEpoch: 3 };
    const versionOf = (signal: { id: string }) => signal.id;
    const refused = { shown: [idOf(round)], versionOf, recipient, acknowledge: () => false };
    expect(telegramIds(telegramPostSignals("project-a", [], loadSeatRounds("project-a"), refused))).toEqual([idOf(round)]);
    // A task round the store does not hold cannot be marked either.
    const unsaved = { ...telegramRound("unsaved-task"), telegramPost: { key: "unsaved", state: "failed", at: "2026-10-01T00:00:00.000Z" } satisfies PrototypeTelegramPost };
    expect(telegramIds(telegramPostSignals("project-a", [telegramTask([unsaved])], [], { shown: [idOf(unsaved)], versionOf, recipient })))
      .toEqual([idOf(unsaved)]);
    expect(findPrototypeRound(null, round.id)!.telegramPost!.seatNotified).toBeUndefined();
  });

  test("a resend that fails under a new key is a new failure and is raised again", () => {
    const round = failedRound("resent-form", { seatNotified: { at: "2026-10-01T00:00:00.000Z", conversationId: "conversation_seat_a", seatEpoch: 3 } });
    insertSeatRound(round);
    expect(telegramIds(telegramPostSignals("project-a", [], loadSeatRounds("project-a")))).toEqual([]);
    mutatePrototypeRound(null, round.id, held => { held.telegramPost = { key: `${round.id}:resend:again`, state: "failed", at: "2026-10-03T00:00:00.000Z", reason: "unavailable" }; });
    expect(telegramIds(telegramPostSignals("project-a", [], loadSeatRounds("project-a")))).toEqual([`prototype-telegram:${round.id}:${round.id}:resend:again`]);
  });
});
