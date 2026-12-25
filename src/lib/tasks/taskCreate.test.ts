import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import { readAttachment, storeAttachment, sweepAttachments } from "./attachments";
import { createTask, patchTask, type PatchTaskOptions, type RecentCreate } from "./commands";
import type { OperatorRequestRule } from "./operatorRequest";
import { defaultTaskDue, formatDue, fromDueInput, isOverdue, toDueInputValue } from "./helpers";
import { isTask, loadTasksFile, saveTasksFile } from "./store";
import type { BoardTask, TaskAttachment } from "./types";

const deps = { now: () => "2026-07-05T10:00:00.000Z", id: () => "task-new" };

function tmpFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-taskcreate-"));
  return path.join(dir, "tasks.json");
}

describe("createTask placement matrix", () => {
  test("pinned requires a position", () => {
    const missing = createTask([], { project: "p", text: "t", placement: "pinned" }, [], deps);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.status).toBe(400);

    const ok = createTask([], { project: "p", text: "t", placement: "pinned", pos: { x: 1, y: 2 } }, [], deps);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.task.placement).toBe("pinned");
      expect(ok.task.pos).toEqual({ x: 1, y: 2 });
    }
  });

  test("unplaced forbids a position and stores none", () => {
    const bad = createTask([], { project: "p", text: "t", placement: "unplaced", pos: { x: 1, y: 2 } }, [], deps);
    expect(bad.ok).toBe(false);

    const ok = createTask([], { project: "p", text: "t", placement: "unplaced" }, [], deps);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.task.placement).toBe("unplaced");
      expect(ok.task.pos).toBeUndefined();
    }
  });

  test("a legacy body (pos, no placement) still creates a pinned task", () => {
    const ok = createTask([], { project: "p", text: "t", pos: { x: 5, y: 6 } }, [], deps);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.task.placement).toBe("pinned");
  });

  test("text is still required; attachments alone never create", () => {
    const att: TaskAttachment = { id: "a", sha256: "a".repeat(64), ext: "png", mime: "image/png", bytes: 3, createdAt: "now" };
    const res = createTask([], { project: "p", text: "   ", placement: "unplaced", attachments: [att] }, [], deps, );
    expect(res.ok).toBe(false);
  });
});

describe("createTask deadline validation", () => {
  test("dueAt and dueTz are both-or-neither", () => {
    const onlyAt = createTask([], { project: "p", text: "t", placement: "unplaced", dueAt: "2026-07-06T09:00:00Z" }, [], deps);
    expect(onlyAt.ok).toBe(false);
    const onlyTz = createTask([], { project: "p", text: "t", placement: "unplaced", dueTz: "Europe/Kyiv" }, [], deps);
    expect(onlyTz.ok).toBe(false);
  });

  test("a garbage IANA zone is rejected", () => {
    const res = createTask([], { project: "p", text: "t", placement: "unplaced", dueAt: "2026-07-06T09:00:00Z", dueTz: "Mars/Phobos" }, [], deps);
    expect(res.ok).toBe(false);
  });

  test("a valid deadline is normalized to a UTC instant", () => {
    const res = createTask([], { project: "p", text: "t", placement: "unplaced", dueAt: "2026-07-06T12:00:00+03:00", dueTz: "Europe/Kyiv" }, [], deps);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.task.dueAt).toBe("2026-07-06T09:00:00.000Z");
      expect(res.task.dueTz).toBe("Europe/Kyiv");
    }
  });
});

describe("createTask attachment refs", () => {
  test("a ref whose bytes are absent from the store is rejected", () => {
    const att: TaskAttachment = { id: "a", sha256: "b".repeat(64), ext: "png", mime: "image/png", bytes: 3, createdAt: "now" };
    const res = createTask([], { project: "p", text: "t", placement: "unplaced", attachments: [att] }, [], { ...deps, attachmentExists: () => false });
    expect(res.ok).toBe(false);
  });

  test("a ref present in the store is attached", () => {
    const att: TaskAttachment = { id: "a", sha256: "c".repeat(64), ext: "png", mime: "image/png", bytes: 3, createdAt: "now" };
    const res = createTask([], { project: "p", text: "t", placement: "unplaced", attachments: [att] }, [], { ...deps, attachmentExists: () => true });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.task.attachments).toEqual([att]);
  });
});

describe("clientRequestId idempotency", () => {
  test("a replay returns the same task and mints no twin", () => {
    const first = createTask([], { project: "p", text: "t", placement: "unplaced", clientRequestId: "req-1" }, [], deps);
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error(first.error);
    const replay = createTask(first.tasks, { project: "p", text: "t", placement: "unplaced", clientRequestId: "req-1" }, first.recentCreates, { now: () => "later", id: () => "task-twin" });
    expect(replay.ok).toBe(true);
    if (!replay.ok) throw new Error(replay.error);
    expect(replay.replay).toBe(true);
    expect(replay.task.id).toBe(first.task.id);
    expect(replay.tasks.length).toBe(1);
  });

  test("the receipt survives a persisted round-trip (simulated restart)", () => {
    const filePath = tmpFile();
    const first = createTask([], { project: "p", text: "t", placement: "unplaced", clientRequestId: "req-2" }, [], deps);
    if (!first.ok) throw new Error(first.error);
    saveTasksFile({ tasks: first.tasks, recentCreates: first.recentCreates }, filePath);

    const reloaded = loadTasksFile(filePath);
    expect(reloaded.recentCreates).toEqual([{ clientRequestId: "req-2", taskId: "task-new" }]);
    const replay = createTask(reloaded.tasks, { project: "p", text: "t", placement: "unplaced", clientRequestId: "req-2" }, reloaded.recentCreates, deps);
    expect(replay.ok).toBe(true);
    if (replay.ok) expect(replay.task.id).toBe("task-new");
  });

  test("a replay after the referenced task was deleted creates a fresh task", () => {
    const recent: RecentCreate[] = [{ clientRequestId: "req-3", taskId: "gone" }];
    const res = createTask([], { project: "p", text: "t", placement: "unplaced", clientRequestId: "req-3" }, recent, deps);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.replay).toBe(false);
      expect(res.task.id).toBe("task-new");
    }
  });
});

describe("patchTask place-on-map and deadline", () => {
  const base: BoardTask = {
    id: "t1",
    project: "p",
    status: "inbox",
    text: "t",
    placement: "unplaced",
    assignments: [],
    createdAt: "2026-07-05T10:00:00.000Z",
    updatedAt: "2026-07-05T10:00:00.000Z",
  };

  test("a pos pins an unplaced task", () => {
    const res = patchTask([base], "t1", { placement: "pinned", pos: { x: 3, y: 4 } }, "now");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.task.placement).toBe("pinned");
      expect(res.task.pos).toEqual({ x: 3, y: 4 });
    }
  });

  test("dueAt:null clears the deadline", () => {
    const withDue: BoardTask = { ...base, dueAt: "2026-07-06T09:00:00.000Z", dueTz: "Europe/Kyiv" };
    const res = patchTask([withDue], "t1", { dueAt: null }, "now");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.task.dueAt).toBeUndefined();
      expect(res.task.dueTz).toBeUndefined();
    }
  });
});

describe("store legacy load", () => {
  test("a row with pos and no placement loads as pinned with fields intact", () => {
    const legacy = {
      id: "old",
      project: "p",
      status: "inbox",
      text: "legacy",
      pos: { x: 7, y: 8 },
      assignments: [],
      createdAt: "2026-07-05T10:00:00.000Z",
      updatedAt: "2026-07-05T10:00:00.000Z",
    };
    expect(isTask(legacy)).toBe(true);
    const filePath = tmpFile();
    fs.writeFileSync(filePath, JSON.stringify({ tasks: [legacy] }));
    const loaded = loadTasksFile(filePath);
    expect(loaded.tasks[0]!.placement).toBe("pinned");
    expect(loaded.tasks[0]!.pos).toEqual({ x: 7, y: 8 });
    expect(loaded.tasks[0]!.dueAt).toBeUndefined(); expect(loaded.tasks[0]!.dueTz).toBeUndefined();
  });
});

describe("deadline render helpers", () => {
  test("overdue derives from the instant only", () => {
    const now = Date.parse("2026-07-06T12:00:00Z");
    expect(isOverdue("2026-07-06T11:00:00Z", now)).toBe(true);
    expect(isOverdue("2026-07-06T13:00:00Z", now)).toBe(false);
    expect(isOverdue("not-a-date", now)).toBe(false);
  });

  test("the chip renders in dueTz, stable across viewer zones", () => {
    const instant = "2026-07-06T09:00:00Z"; // 12:00 in Kyiv (+03)
    const kyiv = formatDue(instant, "Europe/Kyiv", "en");
    const utc = formatDue(instant, "UTC", "en");
    expect(kyiv).toContain("12");
    expect(utc).toContain("09");
  });

  test("a datetime-local value round-trips to a UTC instant and back", () => {
    const parsed = fromDueInput("2026-07-06T12:00");
    expect(parsed).not.toBeNull();
    if (parsed) {
      expect(Number.isFinite(Date.parse(parsed.dueAt))).toBe(true);
      expect(toDueInputValue(parsed.dueAt)).toBe("2026-07-06T12:00");
    }
  });
});

describe("attachment store", () => {
  test("identical bytes upload to one content-addressed file (replay-safe)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-att-"));
    process.env.LLV_STATE_DIR = dir;
    try {
      const bytes = Buffer.from([137, 80, 78, 71, 1, 2, 3]);
      const a = storeAttachment(bytes, "image/png", "now");
      const b = storeAttachment(bytes, "image/png", "later");
      expect(a.ok).toBe(true);
      expect(b.ok).toBe(true);
      if (a.ok && b.ok) {
        expect(a.attachment.sha256).toBe(b.attachment.sha256);
        expect(fs.existsSync(path.join(dir, "attachments", "tasks", `${a.attachment.sha256}.png`))).toBe(true);
      }
    } finally {
      delete process.env.LLV_STATE_DIR;
    }
  });

  test("an unsupported mime is rejected", () => {
    const res = storeAttachment(Buffer.from([1, 2, 3]), "application/pdf", "now");
    expect(res.ok).toBe(false);
  });

  test("a stored attachment is readable by its content address (for reload thumbnails)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-read-"));
    process.env.LLV_STATE_DIR = dir;
    try {
      const bytes = Buffer.from([9, 8, 7, 6, 5]);
      const stored = storeAttachment(bytes, "image/webp", "now");
      if (!stored.ok) throw new Error("store failed");
      const read = readAttachment(stored.attachment.sha256, "webp");
      expect(read?.mime).toBe("image/webp");
      expect(read?.data.equals(bytes)).toBe(true);
      // A bad sha or a path-traversal ext returns null, never arbitrary bytes.
      expect(readAttachment("../etc/passwd", "webp")).toBeNull();
      expect(readAttachment(stored.attachment.sha256, "exe")).toBeNull();
    } finally {
      delete process.env.LLV_STATE_DIR;
    }
  });

  test("the sweep never deletes referenced or young files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-sweep-"));
    process.env.LLV_STATE_DIR = dir;
    try {
      const referenced = storeAttachment(Buffer.from([1, 2, 3, 4]), "image/png", "now");
      const orphan = storeAttachment(Buffer.from([5, 6, 7, 8]), "image/png", "now");
      if (!referenced.ok || !orphan.ok) throw new Error("store failed");
      const task: BoardTask = {
        id: "t",
        project: "p",
        status: "inbox",
        text: "t",
        placement: "unplaced",
        attachments: [referenced.attachment],
        assignments: [],
        createdAt: "now",
        updatedAt: "now",
      };
      const attDir = path.join(dir, "attachments", "tasks");
      const refFile = path.join(attDir, `${referenced.attachment.sha256}.png`);
      const orphanFile = path.join(attDir, `${orphan.attachment.sha256}.png`);
      // Age the orphan past the 7-day TTL; the referenced file stays referenced.
      const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
      fs.utimesSync(orphanFile, old / 1000, old / 1000);
      fs.utimesSync(refFile, old / 1000, old / 1000);

      sweepAttachments([task], Date.now());
      expect(fs.existsSync(refFile)).toBe(true); // referenced: kept despite age
      expect(fs.existsSync(orphanFile)).toBe(false); // unreferenced + old: swept
    } finally {
      delete process.env.LLV_STATE_DIR;
    }
  });
});


describe("new task date policy", () => {
  const input = { project: "p", text: "New work", placement: "unplaced", clientRequestId: "dated-create" };
  test("required missing and past dates leave rows and receipts unchanged", () => {
    const existing: BoardTask[] = [];
    const receipts: RecentCreate[] = [];
    for (const dueAt of [undefined, null, ""]) {
      expect(createTask(existing, { ...input, dueAt }, receipts, { ...deps, requireDue: true }))
        .toMatchObject({ ok: false, code: "TASK_DUE_REQUIRED", field: "dueAt" });
    }
    for (const dueAt of [deps.now(), "2026-07-04T10:00:00Z"]) {
      expect(createTask(existing, { ...input, dueAt }, receipts, { ...deps, requireDue: true }))
        .toMatchObject({ ok: false, code: "TASK_DUE_PAST", field: "dueAt" });
    }
    expect(existing).toEqual([]);
    expect(receipts).toEqual([]);
  });
  test("a date alone uses the transport zone and explicit zones are preserved", () => {
    for (const dueTz of [undefined, "Asia/Tokyo"]) {
      const result = createTask([], { ...input, dueAt: "2026-07-06T12:00:00+03:00", dueTz }, [],
        { ...deps, requireDue: true, dueTimeZone: "Europe/Kyiv" });
      expect(result).toMatchObject({ ok: true, task: { dueAt: "2026-07-06T09:00:00.000Z", dueTz: dueTz ?? "Europe/Kyiv" } });
    }
    expect(createTask([], { ...input, dueAt: "invalid" }, [], { ...deps, requireDue: true })).toMatchObject({ ok: false });
    expect(createTask([], { ...input, dueAt: "2026-07-06T09:00:00Z", dueTz: "invalid" }, [], { ...deps, requireDue: true })).toMatchObject({ ok: false });
  });
  test("the operator default rounds up, leaves an exact hour alone and uses elapsed hours across DST", () => {
    const now = "2026-10-23T10:12:34.567Z";
    expect(defaultTaskDue(Date.parse(now), "Europe/Kyiv")).toEqual({ dueAt: "2026-10-26T11:00:00.000Z", dueTz: "Europe/Kyiv" });
    expect(defaultTaskDue(Date.parse("2026-10-23T10:00:00Z"), "Europe/Kyiv").dueAt).toBe("2026-10-26T10:00:00.000Z");
    expect(createTask([], input, [], { ...deps, now: () => now, defaultDue: true, dueTimeZone: "Europe/Kyiv" }))
      .toMatchObject({ ok: true, task: { dueAt: "2026-10-26T11:00:00.000Z", dueTz: "Europe/Kyiv" } });
  });
  test("system and legacy undated records stay undated and never overdue", () => {
    const made = createTask([], input, [], deps);
    expect(made.ok).toBe(true);
    if (!made.ok) throw new Error(made.error);
    expect(made.task.dueAt).toBeUndefined();
    expect(made.task.dueTz).toBeUndefined();
    const restored = patchTask([made.task], made.task.id, { text: "Legacy work updated" }, deps.now());
    expect(restored.ok).toBe(true);
    if (!restored.ok) throw new Error(restored.error);
    expect(restored.task.dueAt).toBeUndefined();
    expect(isOverdue(restored.task.dueAt ?? "", Date.parse("2099-01-01T00:00:00Z"))).toBe(false);
  });
  test("matched findings retain their existing date and idempotent replays retain the first default", () => {
    const first = createTask([], { ...input, findingKey: "recurrence" }, [], { ...deps, defaultDue: true });
    if (!first.ok) throw new Error(first.error);
    const replay = createTask(first.tasks, input, first.recentCreates, { ...deps, now: () => "2026-08-01T00:00:00Z", defaultDue: true });
    expect(replay).toMatchObject({ ok: true, replay: true, task: { dueAt: first.task.dueAt } });
    const matched = createTask(first.tasks, { ...input, clientRequestId: "next-occurrence", findingKey: "recurrence", dueAt: "2099-01-01T00:00:00Z" }, first.recentCreates, { ...deps, requireDue: true });
    expect(matched).toMatchObject({ ok: true, matched: true, task: { id: first.task.id, dueAt: first.task.dueAt } });
  });
});

describe("operator request mark", () => {
  const at = "2026-07-05T10:00:00.000Z";
  const asked = "2026-07-01T08:00:00.000Z";
  const seat: OperatorRequestRule = () => ({ markedBy: { kind: "seat", conversationId: "conversation_seat" }, via: "seat-chat", quoteRequired: true, clearReasonRequired: true });
  const legatus: OperatorRequestRule = () => ({ markedBy: { kind: "legatus", conversationId: "conversation_legatus" }, via: "legatus", quoteRequired: true, clearReasonRequired: false });
  const operator: OperatorRequestRule = () => ({ markedBy: { kind: "operator" }, via: "seat-chat", quoteRequired: false, clearReasonRequired: false });
  const input = { project: "p", text: "Add the export button", placement: "unplaced" };

  function marked(rule: OperatorRequestRule = seat, request: Record<string, unknown> = { askedAt: asked, quote: "Add the button" }) {
    const made = createTask([], { ...input, operatorRequest: request }, [], { ...deps, operatorRequestRule: rule });
    if (!made.ok) throw new Error(made.error);
    return made.task;
  }
  const refusedOn = (field: string) => ({ ok: false, code: "TASK_INVALID_FIELD", field });

  test("an owner's move from Inbox to Assigned stamps the move's time and leaves a marked task alone", () => {
    const plain = createTask([], input, [], deps);
    if (!plain.ok) throw new Error(plain.error);
    const moveAt = "2026-07-06T11:00:00.000Z";
    const stamp = { operatorRequestStamp: () => ({ via: "board" as const }) };
    expect(patchTask([plain.task], plain.task.id, { status: "assigned" }, moveAt, stamp))
      .toMatchObject({ ok: true, task: { operatorRequest: { askedAt: moveAt, via: "board", quote: null, markedBy: { kind: "server" }, markedAt: moveAt } } });
    const unstamped = patchTask([plain.task], plain.task.id, { status: "assigned" }, moveAt);
    expect(unstamped.ok && unstamped.task.operatorRequest).toBeUndefined();
    const held = patchTask([{ ...plain.task, status: "blocked" }], plain.task.id, { status: "assigned" }, moveAt, stamp);
    expect(held.ok && held.task.operatorRequest).toBeUndefined();
    const original = marked();
    const moved = patchTask([original], original.id, { status: "assigned" }, moveAt, stamp);
    expect(moved.ok && moved.task.operatorRequest).toEqual(original.operatorRequest);
  });

  test("the seat and Legatus declare with a quote; the operator may omit it", () => {
    expect(marked().operatorRequest).toEqual({ askedAt: asked, via: "seat-chat", quote: "Add the button", markedBy: { kind: "seat", conversationId: "conversation_seat" }, markedAt: at });
    expect(marked(legatus).operatorRequest).toMatchObject({ via: "legatus", markedBy: { kind: "legatus", conversationId: "conversation_legatus" } });
    for (const rule of [seat, legatus]) {
      expect(createTask([], { ...input, operatorRequest: { askedAt: asked } }, [], { ...deps, operatorRequestRule: rule })).toMatchObject(refusedOn("operatorRequest"));
    }
    expect(marked(operator, { askedAt: asked, via: "board" }).operatorRequest).toMatchObject({ via: "board", quote: null, markedBy: { kind: "operator" } });
  });

  test("a future ask and a long quote are refused; a credential in the quote is stored redacted", () => {
    const declare = (request: Record<string, unknown>) => createTask([], { ...input, operatorRequest: request }, [], { ...deps, operatorRequestRule: seat });
    expect(declare({ askedAt: "2026-07-05T10:00:01.000Z", quote: "Later" })).toMatchObject(refusedOn("operatorRequest"));
    expect(declare({ askedAt: "yesterday", quote: "Soon" })).toMatchObject(refusedOn("operatorRequest"));
    expect(declare({ askedAt: asked, quote: "x".repeat(281) })).toMatchObject(refusedOn("operatorRequest"));
    expect(declare({ askedAt: asked, quote: "x".repeat(280) })).toMatchObject({ ok: true });
    expect(declare({ askedAt: asked, quote: "Show it", via: "mail" })).toMatchObject(refusedOn("operatorRequest"));
    const name = ["pass", "word"].join("");
    expect(declare({ askedAt: asked, quote: `use ${name}=fixturevalue for it` }))
      .toMatchObject({ ok: true, task: { operatorRequest: { quote: `use ${name}=[redacted] for it` } } });
  });

  test("a repeat keeps the first ask and records the latest", () => {
    const task = marked();
    const again = patchTask([task], task.id, { operatorRequest: { askedAt: "2026-07-04T00:00:00.000Z", quote: "Still not there" } }, at, { operatorRequestRule: legatus });
    expect(again).toMatchObject({ ok: true, task: { operatorRequest: { askedAt: asked, lastAskedAt: "2026-07-04T00:00:00.000Z", quote: "Still not there", via: "seat-chat", markedAt: at } } });
  });

  test("a clear keeps the record; the seat must give a reason", () => {
    const task = marked();
    const clear = (rule: OperatorRequestRule, reason?: string) => patchTask([task], task.id,
      { operatorRequest: null, ...(reason === undefined ? {} : { operatorRequestClearReason: reason }) }, at, { operatorRequestRule: rule });
    expect(clear(seat)).toMatchObject(refusedOn("operatorRequestClearReason"));
    expect(clear(seat, "x".repeat(201))).toMatchObject(refusedOn("operatorRequestClearReason"));
    const cleared = clear(seat, "duplicate of the earlier card");
    expect(cleared.ok && cleared.task.operatorRequest).toEqual({ ...task.operatorRequest!, cleared: { at, by: { kind: "seat", conversationId: "conversation_seat" }, reason: "duplicate of the earlier card" } });
    for (const rule of [legatus, operator]) expect(clear(rule)).toMatchObject({ ok: true, task: { operatorRequest: { cleared: { reason: "" } } } });
    const plain = createTask([], input, [], deps);
    if (!plain.ok) throw new Error(plain.error);
    expect(patchTask([plain.task], plain.task.id, { operatorRequest: null }, at, { operatorRequestRule: legatus })).toMatchObject(refusedOn("operatorRequest"));
  });

  test("closing a marked task needs a note in the same call, and the mark survives done and reopen", () => {
    const task = marked();
    expect(patchTask([task], task.id, { status: "done" }, at, { closeNeedsNote: true })).toMatchObject(refusedOn("note"));
    expect(patchTask([task], task.id, { status: "done", note: "  " }, at, { closeNeedsNote: true })).toMatchObject(refusedOn("note"));
    const closed = patchTask([task], task.id, { status: "done", note: "Shipped in the last build." }, at, { closeNeedsNote: true });
    expect(closed).toMatchObject({ ok: true, task: { status: "done", operatorRequest: task.operatorRequest } });
    if (!closed.ok) throw new Error(closed.error);
    expect(patchTask(closed.tasks, task.id, { status: "inbox" }, at, { closeNeedsNote: true }))
      .toMatchObject({ ok: true, task: { status: "inbox", operatorRequest: task.operatorRequest } });
    /* A merge that finishes the task closes it without a note. */
    expect(patchTask([task], task.id, { status: "done" }, at)).toMatchObject({ ok: true, task: { operatorRequest: task.operatorRequest } });
    const plain = createTask([], input, [], deps);
    if (!plain.ok) throw new Error(plain.error);
    expect(patchTask([plain.task], plain.task.id, { status: "done" }, at, { closeNeedsNote: true })).toMatchObject({ ok: true });
  });

  test("clearing the mark in the closing call does not waive the note", () => {
    const task = marked();
    const rule: PatchTaskOptions["operatorRequestRule"] = () => ({ markedBy: { kind: "operator" }, via: "seat-chat", quoteRequired: false, clearReasonRequired: false });
    const tasks = [task];
    const before = JSON.stringify(tasks);
    const options = { closeNeedsNote: true, operatorRequestRule: rule };
    expect(patchTask(tasks, task.id, { status: "done", operatorRequest: null }, at, options)).toMatchObject(refusedOn("note"));
    expect(JSON.stringify(tasks)).toBe(before);
    expect(patchTask(tasks, task.id, { status: "done", operatorRequest: null, note: "Never the operator's." }, at, options))
      .toMatchObject({ ok: true, task: { status: "done", operatorRequest: { cleared: { at } } } });
  });

  test("a write without a caller rule can neither set nor clear the mark", () => {
    const request = { askedAt: asked, quote: "Add the button" };
    expect(createTask([], { ...input, operatorRequest: request }, [], deps)).toMatchObject(refusedOn("operatorRequest"));
    expect(createTask([], { ...input, operatorRequest: request }, [], { ...deps, operatorRequestRule: () => null })).toMatchObject(refusedOn("operatorRequest"));
    const task = marked();
    for (const write of [{ operatorRequest: request }, { operatorRequest: null }, { operatorRequestClearReason: "no" }]) {
      expect(patchTask([task], task.id, write, at)).toMatchObject(refusedOn("operatorRequest"));
    }
    const edited = patchTask([task], task.id, { text: "Renamed", status: "assigned" }, at);
    expect(edited.ok && edited.task.operatorRequest).toEqual(task.operatorRequest);
  });

  test("a recurring finding applies a declared mark under the same rule", () => {
    const first = createTask([], { ...input, findingKey: "export-button" }, [], deps);
    if (!first.ok) throw new Error(first.error);
    const again = { ...input, findingKey: "export-button", operatorRequest: { askedAt: asked, quote: "Add the button" } };
    expect(createTask(first.tasks, again, first.recentCreates, deps)).toMatchObject(refusedOn("operatorRequest"));
    expect(createTask(first.tasks, again, first.recentCreates, { ...deps, operatorRequestRule: seat }))
      .toMatchObject({ ok: true, matched: true, task: { id: first.task.id, operatorRequest: { askedAt: asked } } });
  });
});
