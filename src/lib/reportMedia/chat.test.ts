import { fixtureUuid } from "@/lib/testing/fixtureUuid";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { GET as image } from "@/app/api/image/route";
import { withMaterialFixture } from "@/lib/artifact/materialFixture";
import { confirmedPicture, MATERIAL_HEADER } from "@/lib/artifact/materialSource";
import { createEngineHostLedgerProjection, projectEngineHostEvent } from "@/lib/runtime/engineHostEvents";
import { reportRow, reportMediaRoot } from "./lookup";
import { chatMention } from "./mention";
import { expect, test } from "bun:test";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { criticLane, criticAttempt } from "@/lib/prototypeReview/criticGate.fixture";
import { chatPictureOutcome, chatPictures, keepChatPictures, pictureCorrelation } from "./chat";

test("a completed assistant item can select only its active lane's direct picture paths", () => {
  const lane = criticLane();
  lane.id = "ab12cd34";
  lane.worktreeDir = statePath("scratch", "fixture-pipeline-" + lane.id);
  const attempt = criticAttempt(lane);
  attempt.conversationId = "conversation_fixture";
  attempt.state = "running";
  attempt.completedAt = null;
  const scope = { type: "session" as const, id: attempt.conversationId };
  const image = statePath("evidence", lane.id, "board.png");
  const checked = path.join(lane.worktreeDir, "other.png");
  const foreign = statePath("evidence", "bb12cd34", "other.png");
  const lookup = (id: string) => id === lane.id ? lane : null;
  const payload = { phase: "completed", conversationId: scope.id, item: { type: "agentMessage",
    text: "![board](" + image + ") " + checked + " " + foreign + " " + image + "/../escape.png" } };
  const select = (message: Record<string, unknown>, owners = [lane.id], round = 1, stageId = "critic") =>
    chatPictures(scope.id, message, () => owners.map(containerId => ({ containerId, stageId, round })), lookup);
  expect(select(payload, [lane.id], 2)).toBeUndefined();
  expect(select(payload, [lane.id], 1, "publish")).toBeUndefined();
  expect(select(payload, [lane.id, lane.id])).toBeUndefined();
  expect(select(payload, [])).toBeUndefined();
  expect(select(payload, [lane.id, "bb12cd34"])).toBeUndefined();
  expect(select(payload, ["bb12cd34"])).toBeUndefined();
  expect(select(payload)).toEqual({ lane: lane.id, paths: [image, checked] });
  expect(select({ ...payload, voiceResponse: { text: checked, responseId: "message:suffix:10" } }))
    .toEqual({ lane: lane.id, paths: [image, checked] });
  expect(select({ ...payload, item: { type: "imageView", path: image } }))
    .toEqual({ lane: lane.id, paths: [image] });
  expect(select({ ...payload, phase: "started" })).toBeUndefined();
  expect(select({ ...payload, conversationId: "conversation_other" })).toBeUndefined();
  expect(select({ ...payload, item: { type: "userMessage", text: image } })).toBeUndefined();
  expect(select({ ...payload, item: { type: "userMessage" }, voiceResponse: { text: image } })).toBeUndefined();
  attempt.state = "passed";
  expect(select(payload)).toBeUndefined();
  attempt.state = "running";
  attempt.completedAt = "2026-10-12T10:01:00Z";
  expect(select(payload)).toBeUndefined();
});

test("a completed host event retains addressed bytes without inferring a build from a later receipt", () =>
  withMaterialFixture(async ({ lane, evidence, render, git }) => {
    const conversation = "conversation_bound" as const;
    const png = Buffer.from([137,80,78,71,13,10,26,10]);
    const address = (bytes: Buffer, name: string) => path.join(evidence, createHash("sha256").update(bytes).digest("hex") + "-0-" + name);
    const file = address(png, "board.png");
    const registry = { conversationMemberships: () => [{ conversationId: conversation, kind: "pipeline" as const, containerId: lane.id,
      role: "builder", slot: "design", stageId: "design", stageOrder: 1, round: 1, parentConversationId: null, createdAt: lane.createdAt }] };
    const project = createEngineHostLedgerProjection();
    async function record(id: string, seq: number, owns = () => true) {
      const projected = projectEngineHostEvent(conversation, "codex:thread", project({ kind: "item", turnId: "turn", seq, phase: "completed",
        item: { type: "agentMessage", id, text: "![board](" + file + ")" } }));
      if (!projected || projected.kind !== "item") throw new Error("expected item");
      await keepChatPictures(conversation, projected.payload, registry, () => lane, owns);
    }
    await render(file, png);
    await record("first", 1);
    const prefix = address(png, "prefix.png");
    await render(prefix, png);
    const complete = { conversationId: conversation, phase: "completed", item: { type: "agentMessage", id: "whole", text: prefix + " " + file },
      voiceResponse: { responseId: "whole:suffix:42", text: file } };
    await keepChatPictures(conversation, complete, registry, () => lane, () => true);
    for (const name of [prefix, file]) {
      expect(reportRow(name, chatMention(conversation, "whole"))?.source).toMatchObject({ kind: "unknown" });
      expect(reportRow(name, chatMention(conversation, "whole:suffix:42"))).toBeUndefined();
    }
    const viewed = { ...complete, item: { type: "imageView", path: prefix, id: "view" } };
    await keepChatPictures(conversation, viewed, registry, () => lane, () => true);
    expect(reportRow(prefix, chatMention(conversation, "view"))?.source).toMatchObject({ kind: "unknown" });
    expect(await keepChatPictures(conversation, { ...complete, item: { ...complete.item, id: undefined } },
      registry, () => lane, () => true)).toBeUndefined();
    let owns = true;
    const crossing = { ...complete, item: { ...complete.item, id: "handoff" } };
    await expect(keepChatPictures(conversation, crossing, registry, () => lane, () => owns, {
      commitAsOwner: async publish => { owns = false; publish(); },
    })).rejects.toThrow("chat picture owner changed");
    expect(reportRow(file, chatMention(conversation, "handoff"))).toBeUndefined();
    await keepChatPictures(conversation, crossing, registry, () => lane, () => true);
    expect(reportRow(prefix, chatMention(conversation, "handoff"))?.source).toMatchObject({ kind: "unknown" });
    const dir = statePath("evidence", lane.id, "render-" + fixtureUuid(1));
    fs.mkdirSync(dir);
    try {
      const bound = path.join(dir, createHash("sha256").update(png).digest("hex") + "-0-panel.png");
      const replay = (id: string) => keepChatPictures(conversation, { ...complete, item: { ...complete.item,
        id, text: file, content: [{ type: "output_text", text: bound }] } }, registry, () => lane, () => true, { replay: true });
      await render(bound, png);
      expect(await replay("interrupted")).toEqual([bound]);
      await render(bound, Buffer.concat([png, Buffer.from("replacement")]));
      expect(await replay("interrupted")).toEqual([bound]);
      expect(await replay("lost")).toEqual([]);
      expect(reportRow(bound, chatMention(conversation, "lost"))).toBeUndefined();
      expect(await keepChatPictures(conversation, { ...complete, item: { ...complete.item, id: "legacy", text: path.join(evidence, "legacy.png") } },
        registry, () => lane, () => true, { replay: true })).toEqual([]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    git(lane.worktreeDir, "commit", "-q", "--allow-empty", "-m", "next");
    await render(file, Buffer.concat([png, Buffer.from("new")]));
    await record("second", 2);
    expect(reportRow(file, chatMention(conversation, "second"))).toBeUndefined();
    expect(await keepChatPictures(conversation, complete, registry, () => lane, () => false, { replay: true }))
      .toEqual([prefix, file]);
    expect(reportRow(file, chatMention(conversation, "whole"))?.source).toMatchObject({ kind: "unknown" });
    {
      const mention = chatMention(conversation, "first");
      const url = "http://127.0.0.1/api/image?path=" + encodeURIComponent(file) + "&mention=" + mention + "&live=1";
      const response = await image(new NextRequest(url, { headers: { host: "127.0.0.1", [MATERIAL_HEADER]: "1" } }));
      expect(response.status).toBe(200);
      const reading = await confirmedPicture(response, await response.blob(), null);
      expect(reading?.source).toMatchObject({ kind: "unknown" });
    }
    const copies = () => fs.readdirSync(reportMediaRoot()).filter(name => name.endsWith(".png")).sort();
    const held = copies();
    await render(file, png);
    for (const loseAt of [1, 2, 3, 4, 5]) {
      let checks = 0;
      const id = "retired-" + loseAt;
      await record(id, 2 + loseAt, () => ++checks < loseAt).catch(error => {
        if (error.message !== "chat picture owner changed") throw error;
      });
      expect(checks).toBe(loseAt);
      expect(copies()).toEqual(held);
      expect(reportRow(file, chatMention(conversation, id))).toBeUndefined();
    }
  }));

test("a busy writer or split publish leaves a durable outcome, and a cold retry cannot advance the same item twice", () =>
  withMaterialFixture(async ({ lane, evidence }) => {
    const { AgentRegistry } = await import("@/lib/agent/registry");
    const { RuntimeJournal } = await import("@/runtime-host/journal");
    const conversation = "conversation_bound" as const;
    const registry = { conversationMemberships: () => [{ conversationId: conversation, kind: "pipeline" as const, containerId: lane.id,
      role: "builder", slot: "design", stageId: "design", stageOrder: 1, round: 1, parentConversationId: null, createdAt: lane.createdAt }] };
    const png = Buffer.from([137,80,78,71,13,10,26,10]);
    const file = path.join(evidence, createHash("sha256").update(png).digest("hex") + "-0-held.png");
    const event = (id: string, seq: number) => projectEngineHostEvent(conversation, "codex:thread", {
      kind: "item", turnId: "turn", seq, phase: "completed", item: { type: "imageView", path: file, id },
    })!;
    const record = (id: string, seq: number, commitAsOwner?: (publish: () => void) => Promise<void>, replay = false) =>
      chatPictureOutcome(conversation, event(id, seq).payload, registry, () => lane, () => true, { commitAsOwner, replay });
    fs.writeFileSync(file, png);
    const db = path.join(evidence, "custody.sqlite");
    const owner = new AgentRegistry(path.join(evidence, "custody.json"), undefined, undefined,
      { sqliteMode: "sqlite", sqliteFilename: db });
    const journalFile = path.join(evidence, "events.sqlite");
    const journal = new RuntimeJournal(journalFile, { now: () => 100 });
    try {
      // The child holds the real writer until stdin closes. No sleep races.
      const blocker = Bun.spawn([process.execPath, "-e", `
        import { Database } from "bun:sqlite";
        const db = new Database(process.env.FIXTURE_DB);
        try {
          db.exec("BEGIN IMMEDIATE");
          console.log("ready");
          await Bun.stdin.text();
          db.exec("ROLLBACK");
        } finally { db.close(); }
      `], { env: { ...process.env, FIXTURE_DB: db }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      try {
        const ready = await blocker.stdout.getReader().read();
        expect(new TextDecoder().decode(ready.value).trim()).toBe("ready");
        const outcome = await record("blocked", 1, publish => owner.publishHostPictures(publish));
        expect(outcome).toBe("unavailable-busy");
        expect(() => pictureCorrelation(file)).toThrow("invalid material outcome");
        const saved = journal.append({ ...event("blocked", 1), correlationId: pictureCorrelation(outcome!) });
        expect(saved.correlationId).toBe("material:unavailable-busy");
        expect(journal.producerCursor("codex-app-server", "engine-host:codex:thread:")).toBe(1);
      } finally {
        await blocker.stdin.end();
        const [errors, code] = await Promise.all([new Response(blocker.stderr).text(), blocker.exited]);
        expect(code, errors).toBe(0);
      }
      // Transfer the fixture's custody flag in another process through
      // the same SQLite writer, while this intake is waiting to publish.
      const marker = path.join(evidence, "successor");
      const transfer = async (publish: () => void) => {
        const child = Bun.spawn([process.execPath, "-e", `
          import { AgentRegistry } from ${JSON.stringify(new URL("../agent/registry.ts", import.meta.url).pathname)};
          import fs from "node:fs";
          const next = new AgentRegistry(process.env.FIXTURE_JSON, undefined, undefined,
            { sqliteMode: "sqlite", sqliteFilename: process.env.FIXTURE_DB });
          try {
            await next.publishHostPictures(() => fs.writeFileSync(process.env.MARKER, "claimed", { flag: "wx" }));
          } finally { next.close(); }
        `], { env: { ...process.env, FIXTURE_DB: db, FIXTURE_JSON: path.join(evidence, "custody.json"), MARKER: marker },
          stdout: "ignore", stderr: "pipe" });
        const [errors, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
        if (code !== 0) throw new Error(errors);
        await owner.publishHostPictures(publish);
      };
      expect(await chatPictureOutcome(conversation, event("transferred", 2).payload, registry, () => lane,
        () => !fs.existsSync(marker), { commitAsOwner: transfer })).toBe("unavailable-owner");
      expect(reportRow(file, chatMention(conversation, "transferred"))).toBeUndefined();
      expect(journal.producerCursor("codex-app-server", "engine-host:codex:thread:")).toBe(1);
      expect(await record("transferred", 2, publish => owner.publishHostPictures(publish), true)).toBe(chatMention(conversation, "transferred"));
      expect(await record("split", 3, publish => owner.publishHostPictures(() => {
        fs.unlinkSync(path.join(reportMediaRoot(), "index.next"));
        publish();
      }))).toBe("unavailable-write");
      expect(await record("split", 3, undefined, true)).toBe("unavailable-missing");
      expect(await record("saved", 4, publish => owner.publishHostPictures(publish))).toBe(chatMention(conversation, "saved"));
      fs.writeFileSync(file, Buffer.concat([png, Buffer.from("B")]));
      expect(await record("saved", 4, undefined, true)).toBe(chatMention(conversation, "saved"));
      expect(await record("queued", 5)).toBe("unavailable-missing");
      expect(reportRow(file, chatMention(conversation, "queued"))).toBeUndefined();
    } finally { journal.close(); owner.close(); }
    const retry = Bun.spawn([process.execPath, "-e", `
      import assert from "node:assert/strict";
      import { RuntimeJournal } from ${JSON.stringify(new URL("../../runtime-host/journal.ts", import.meta.url).pathname)};
      import { chatPictureOutcome, pictureCorrelation } from ${JSON.stringify(new URL("./chat.ts", import.meta.url).pathname)};
      import { findPipelineRecord } from ${JSON.stringify(new URL("../pipelines/store.ts", import.meta.url).pathname)};
      const journal = new RuntimeJournal(process.env.JOURNAL_FILE, { now: () => 200 });
      try {
        const input = JSON.parse(process.env.FIXTURE_EVENT);
        assert.equal(journal.producerCursor("codex-app-server", "engine-host:codex:thread:"), 1);
        const duplicate = journal.append(input);
        assert.equal(duplicate.correlationId, "material:unavailable-busy");
        assert.equal(journal.append(input).seq, duplicate.seq);
        const members = JSON.parse(process.env.FIXTURE_MEMBERS);
        for (const [item, expected] of JSON.parse(process.env.FIXTURE_REPLAY)) {
          const outcome = await chatPictureOutcome(item.payload.conversationId, item.payload,
            { conversationMemberships: () => members }, findPipelineRecord, () => true, { replay: true });
          assert.equal(outcome, expected);
          const append = { ...item, correlationId: pictureCorrelation(outcome) };
          const first = journal.append(append);
          assert.equal(journal.append(append).seq, first.seq);
          assert.equal(first.correlationId, "material:" + expected);
        }
        assert.equal(journal.producerCursor("codex-app-server", "engine-host:codex:thread:"), 5);
      } finally { journal.close(); }
    `], { env: { ...process.env, JOURNAL_FILE: journalFile, FIXTURE_EVENT: JSON.stringify(event("blocked", 1)),
      FIXTURE_MEMBERS: JSON.stringify(registry.conversationMemberships()), FIXTURE_REPLAY: JSON.stringify([
        [event("transferred", 2), chatMention(conversation, "transferred")], [event("split", 3), "unavailable-missing"], [event("saved", 4), chatMention(conversation, "saved")],
        [event("queued", 5), "unavailable-missing"],
      ]) },
      stdout: "ignore", stderr: "pipe" });
    const [errors, code] = await Promise.all([new Response(retry.stderr).text(), retry.exited]);
    expect(code, errors).toBe(0);
  }), 30000);

test("the producer pins ordinary paths before attach, including identical bytes witnessed on a new revision", () =>
  withMaterialFixture(async ({ lane, git, evidence, render }) => {
    const { pinChatEvent, chatAdmission, watchChatPictures } = await import("./intake");
    const conversation = "conversation_bound" as const;
    const registry = { conversationMemberships: () => [{ conversationId: conversation, kind: "pipeline" as const, containerId: lane.id,
      role: "builder", slot: "design", stageId: "design", stageOrder: 1, round: 1, parentConversationId: null, createdAt: lane.createdAt }] };
    const file = path.join(evidence, "ordinary.png");
    const bytes = Buffer.from([137,80,78,71,13,10,26,10]);
    const event = (id: string, seq: number) => ({ kind: "item" as const, turnId: "turn", seq, phase: "completed" as const,
      item: { type: "imageView", path: file, id } });
    const host = {};
    const { chatPictureScope } = await import("./chat");
    const stop = watchChatPictures(host, paths => chatPictureScope(conversation, paths, registry, () => lane, () => true));
    const record = (item: ReturnType<typeof event>, admission = chatAdmission(item, host)) => chatPictureOutcome(conversation, { ...item, conversationId: conversation },
      registry, () => lane, () => true, { admission });
    try {
      await render(file, bytes);
      const first = event("plain", 61);
      const queued = event("behind", 62);
      pinChatEvent(first, host);
      pinChatEvent(queued, host);
      const queuedPin = chatAdmission(queued, host);
      expect((await queuedPin)?.digests.get(file)).toBe(createHash("sha256").update(bytes).digest("hex"));
      expect(await record(first)).toBe(chatMention(conversation, first.item.id));
      expect(reportRow(file, chatMention(conversation, first.item.id))?.source).toMatchObject({ kind: "unknown" });
      git(lane.worktreeDir, "commit", "-q", "--allow-empty", "-m", "same pixels");
      fs.unlinkSync(file);
      await render(file, bytes);
      expect(await record(queued, queuedPin)).toBe("unavailable-changed");
      expect(reportRow(file, chatMention(conversation, queued.item.id))).toBeUndefined();
      const latest = event("later", 63);
      pinChatEvent(latest, host);
      expect(await record(latest)).toBe(chatMention(conversation, latest.item.id));
      expect(reportRow(file, chatMention(conversation, latest.item.id))).toMatchObject({
        identity: "unavailable-unbound", source: { kind: "unknown" },
      });
      const { pictureRaces } = await import("./pictureRace.fixture");
      await pictureRaces(path.join(evidence, "race"), async text => {
        const item = { ...event("races", 64), item: { type: "agentMessage", id: "races", text } };
        pinChatEvent(item, host);
        const payload = { ...item, conversationId: conversation };
        const first = await chatPictureOutcome(conversation, payload, registry, () => lane, () => true,
          { admission: chatAdmission(item, host) });
        expect(await chatPictureOutcome(conversation, payload, registry, () => lane, () => true,
          { replay: true, admission: null })).toBe(first);
        return first!;
      });
    } finally { stop(); }
  }));

test.each(["codex", "claude", "copilot", "antigravity"] as const)("%s N keeps its own answer after loss, N+1, compaction and cold restart", async engine => {
  const { RuntimeJournal, MATERIAL_RECEIPTS } = await import("@/runtime-host/journal");
  const dir = fs.mkdtempSync(path.join((await import("node:os")).tmpdir(), "media-journal-"));
  const file = path.join(dir, "journal.sqlite");
  const event = (seq: number) => ({ ...projectEngineHostEvent("conversation_bound", engine + ":thread", {
    kind: "item", turnId: "turn", seq, phase: "completed", item: { type: "agentMessage", id: "n-" + seq, text: "frame" },
  })!, correlationId: pictureCorrelation(seq === 1 ? "unavailable-busy" : "unavailable-write") });
  try {
    const journal = new RuntimeJournal(file, { now: () => 100 });
    try {
      journal.append(event(1)); // response lost
      expect(journal.append(event(1)).seq).toBe(1);
      expect(journal.append(event(2)).seq).toBe(2);
      expect(() => journal.append({ ...event(3), causationId: "x".repeat(4096) })).toThrow("exceeds its bound");
      expect(journal.publishedSeq()).toBe(2);
      journal.compact(1);
      expect(journal.replay(0).floorSeq).toBe(1);
      journal.maintainProducerReceipts();
    } finally { journal.close(); }
    // Place the next allocation exactly across the persisted FIFO boundary.
    // No repeated append loop or fake in-process cursor.
    const { Database } = await import("bun:sqlite");
    const db = new Database(file);
    try {
      expect(db.query("UPDATE material_receipts SET ticket=? WHERE ticket=2").run(MATERIAL_RECEIPTS).changes).toBe(1);
    } finally { db.close(); }
    const child = Bun.spawn([process.execPath, "-e", `
      import assert from "node:assert/strict";
      import { RuntimeJournal } from ${JSON.stringify(new URL("../../runtime-host/journal.ts", import.meta.url).pathname)};
      const journal = new RuntimeJournal(process.env.JOURNAL_FILE, { now: () => 200 });
      try {
        const input = JSON.parse(process.env.FIRST);
        assert.throws(() => journal.append({ ...input, payload: { ...input.payload, phase: "started" } }), /does not match/);
        assert.throws(() => journal.append({ ...input, scope: { type: "session", id: "conversation_other" } }), /does not match/);
        const first = journal.append({ ...input, correlationId: "material:unavailable-missing" });
        assert.equal(first.seq, 1);
        assert.equal(first.producer.eventKey, input.producer.eventKey);
        assert.equal(first.correlationId, "material:unavailable-busy");
        assert.deepEqual(journal.append(input), first);
        assert.equal(journal.producerCursor(input.producer.kind, input.producer.eventKey.slice(0, -1)), 2);
        assert.equal(journal.append(JSON.parse(process.env.THIRD)).seq, 3);
        assert.throws(() => journal.append(input), /outside retained history/);
        assert.equal(journal.producerCursor(input.producer.kind, input.producer.eventKey.slice(0, -1)), 3);
      } finally { journal.close(); }
    `], { env: { ...process.env, JOURNAL_FILE: file, FIRST: JSON.stringify(event(1)), THIRD: JSON.stringify(event(3)) },
      stdout: "ignore", stderr: "pipe" });
    const [error, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect(code, error).toBe(0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("host picture admission releases consumed slots and a cold process never inherits a pin", async () => {
  const script = `
    import assert from "node:assert/strict";
    import { chatAdmission, HOST_PICTURE_LIMIT, pinChatEvent, watchChatPictures } from ${JSON.stringify(new URL("./intake.ts", import.meta.url).pathname)};
    const host = {};
    const event = seq => ({ seq, phase: "completed", kind: "item", turnId: "turn",
      item: { type: "imageView", path: "/fixture/frame.png", id: "image-" + seq } });
    const first = event(1);
    const stop = watchChatPictures(host, () => ({ fence: "fixture", paths: [] }));
    assert.equal(chatAdmission(first, host), null);
    pinChatEvent(first, host);
    for (let seq = 2; seq <= HOST_PICTURE_LIMIT; seq++) pinChatEvent(event(seq), host);
    const overflow = event(HOST_PICTURE_LIMIT + 1);
    pinChatEvent(overflow, host);
    assert.equal(chatAdmission(overflow, host), null);
    assert.equal(chatAdmission(event(1), host), null);
    assert.equal((await chatAdmission(first, host)).fence, "fixture");
    assert.equal(chatAdmission(first, host), null);
    const next = event(HOST_PICTURE_LIMIT + 2);
    pinChatEvent(next, host);
    assert.equal((await chatAdmission(next, host)).fence, "fixture");
    stop();
  `;
  for (const generation of [1, 2]) {
    const child = Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "pipe" });
    const [error, status] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    expect(status, "generation " + generation + " " + error).toBe(0);
  }
});

test("completed Claude and Antigravity messages use only the recorded message identity", () =>
  withMaterialFixture(async ({ lane, evidence }) => {
    const { pinChatEvent, watchChatPictures, chatAdmission } = await import("./intake");
    const { chatPictureScope } = await import("./chat");
    const { extractLineImages } = await import("@/lib/taskAlbum/extract");
    const conversation = "conversation_bound" as const;
    const registry = { conversationMemberships: () => [{ conversationId: conversation, kind: "pipeline" as const, containerId: lane.id,
      role: "builder", slot: "design", stageId: "design", stageOrder: 1, round: 1, parentConversationId: null, createdAt: lane.createdAt }] };
    const file = path.join(evidence, "panel.png");
    fs.writeFileSync(file, Buffer.from([137,80,78,71,13,10,26,10]));
    const content = [{ type: "text", text: file }];
    const host = {};
    const stop = watchChatPictures(host, paths => chatPictureScope(conversation, paths, registry, () => lane, () => true));
    try {
      const cases = [
        ["claude", "row-a", { type: "assistant", uuid: "row-a", message: { id: "response-a", role: "assistant", content } }],
        ["claude", "response-b", { type: "assistant", message: { id: "response-b", role: "assistant", content } }],
        ["antigravity", "row-c", { type: "acpPictures", messageId: "row-c", paths: [file] }],
        ["claude", null, { type: "assistant", message: { role: "assistant", content } }],
      ] as const;
      for (const [i, [engine, id, item]] of cases.entries()) {
        const event = { kind: "item" as const, turnId: "turn", phase: "completed" as const, item, seq: i + 1 };
        pinChatEvent(event, host);
        const ledger = createEngineHostLedgerProjection()(event);
        const projection = projectEngineHostEvent(conversation, engine + ":thread", ledger)!;
        if (ledger.kind !== "item") throw new Error("expected completed item");
        const result = await chatPictureOutcome(conversation, { ...projection.payload, item: ledger.item },
          registry, () => lane, () => true, { admission: chatAdmission(event, host) });
        expect(result).toBe(id ? chatMention(conversation, id) : "unavailable-unbound");
        if (id) {
          expect(reportRow(file, result)?.hiddenPathPolicy).toBe(2);
          const line = engine === "antigravity" ? { type: "assistant.message", data: { messageId: id, content: file } } : item;
          expect(extractLineImages(line, new Map())[0]?.itemId).toBe(id);
        }
      }
      expect(reportRow(file, chatMention(conversation, "response-a"))).toBeUndefined();
      const expired = { kind: "item" as const, turnId: "turn", seq: 5, phase: "completed" as const,
        item: { type: "assistant", uuid: "delayed", message: { role: "assistant", content } } };
      const { spyOn } = await import("bun:test");
      const timeout = new AbortController();
      const hook = spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
      try {
        pinChatEvent(expired, host);
        timeout.abort(new DOMException("expired", "TimeoutError"));
      } finally { hook.mockRestore(); }
      expect(await chatPictureOutcome(conversation, { ...expired, conversationId: conversation }, registry, () => lane,
        () => true, { admission: chatAdmission(expired, host) })).toBe("unavailable-expired");
      expect(reportRow(file, chatMention(conversation, "delayed"))).toBeUndefined();
    } finally { stop(); }
  }));
