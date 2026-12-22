import { expect, test } from "bun:test";
import { encodeTask, decodeWireRow, TASK_WIRE_VERSION } from "./taskWire";
import { prototypeReviewReplica } from "@/lib/prototypeReview/model";
import { isPrototypeReplica } from "@/lib/prototypeReview/replica";
import { questions } from "@/lib/prototypeReview/questionnaire.fixture";
import type { BoardTask } from "@/lib/tasks/types";
const self = { id: ["00000000", "0000", "0000", "0000", "000000000002"].join("-"), prefix: "aaaaaaaa" };
const task: BoardTask = { id: ["00000000", "0000", "0000", "0000", "000000000001"].join("-"), project: `repo-${"a".repeat(32)}`, text: "Before work", status: "inbox", placement: "unplaced", assignments: [], createdAt: "2026-10-09T00:00:00Z", updatedAt: "2026-10-09T00:00:00Z" };
test("v6 questionnaire replicas round trip; v5 peers still receive the task without the replica", () => {
  const round = { id: `pr_${"a".repeat(32)}`, taskId: task.id, project: task.project, title: "Before work", createdAt: task.createdAt, source: { conversationId: null }, publicationKey: "question", inputDigest: "digest", variants: [], questions };
  const withQuestions = { ...task, prototypeReviews: [round] };
  expect(TASK_WIRE_VERSION).toBe(9);
  const replica = prototypeReviewReplica(withQuestions)!;
  expect(isPrototypeReplica(replica, task.id, task.project)).toBe(true);
  expect(decodeWireRow(encodeTask(withQuestions, self, { peerTaskWireVersion: 6 }).row)).toHaveProperty("prototypeReviewReplica");
  expect(encodeTask(withQuestions, self, { peerTaskWireVersion: 5 }).row).not.toHaveProperty("prototypeReviewReplica");
  const decided = { ...round, decision: { chosen: [], answers: questions.map(q => ({ questionId: q.id, options: [0] })), skipped: true as const, comment: "", at: task.createdAt, delivery: { state: "sent" as const, clientMessageId: "answer", conversationId: null, text: "answer" } } };
  const answered = prototypeReviewReplica({ ...task, prototypeReviews: [decided] })!;
  expect(isPrototypeReplica(answered, task.id, task.project)).toBe(true);
  const malformed = structuredClone(answered); malformed.rounds[0]!.decision!.answers![0]!.options = [99];
  expect(isPrototypeReplica(malformed, task.id, task.project)).toBe(false);
  const variantsOnly = { ...round, questions: undefined, variants: [{ number: 1, name: "Compact", description: "Compact", frames: [], videos: [] }] };
  expect(encodeTask({ ...task, prototypeReviews: [variantsOnly] }, self, { peerTaskWireVersion: 5 }).row).toHaveProperty("prototypeReviewReplica");
});


test("rejected variants survive the strict replica wire and local critic evidence is omitted", () => {
  const round = { id: `pr_${"b".repeat(32)}`, taskId: task.id, project: task.project, title: "Redo", createdAt: task.createdAt, source: { conversationId: null }, publicationKey: "redo", inputDigest: "digest",
    critic: { pipelineId: "lane", stageId: "critic", attempt: 1, outcome: "passed" as const },
    variants: [{ number: 1, name: "Compact", description: "Compact", frames: [], videos: [] }],
    decision: { chosen: [], rejected: true as const, comment: "Simplify the layout.", at: task.createdAt, delivery: { state: "sent" as const, clientMessageId: "redo", conversationId: null, text: "Corrections" } } };
  const rejected = { ...task, prototypeReviews: [round] };
  const replica = prototypeReviewReplica(rejected)!;
  expect(replica.summary.decision?.rejected).toBe(true); expect(replica.rounds[0]).not.toHaveProperty("critic");
  expect(isPrototypeReplica(replica, task.id, task.project)).toBe(true);
  const wire = decodeWireRow(encodeTask(rejected, self).row);
  expect(wire && "prototypeReviewReplica" in wire && wire.prototypeReviewReplica?.rounds[0]?.decision?.rejected).toBe(true);
  for (const change of ["no-corrections", "chosen", "no-variants"] as const) {
    const invalid = structuredClone(replica);
    if (change === "no-corrections") invalid.rounds[0]!.decision!.comment = "  ";
    if (change === "chosen") invalid.rounds[0]!.decision!.chosen = [1];
    if (change === "no-variants") invalid.rounds[0]!.variants = [];
    expect(isPrototypeReplica(invalid, task.id, task.project)).toBe(false);
  }
});

test("v7 skipped answers round trip and withhold the replica from v6 peers", () => {
  const answers = questions.map((q, i) => ({ questionId: q.id, options: i === 1 ? [] : [0], ...(i === 1 ? { skipped: true as const } : {}) }));
  const round = { id: `pr_${"c".repeat(32)}`, taskId: task.id, project: task.project, title: "Before work", createdAt: task.createdAt, source: { conversationId: null }, publicationKey: "skip", inputDigest: "digest", variants: [], questions,
    decision: { chosen: [], answers, comment: "", at: task.createdAt, delivery: { state: "sent" as const, clientMessageId: "skip", conversationId: null, text: "answer" } } };
  const decided = { ...task, prototypeReviews: [round] };
  const replica = prototypeReviewReplica(decided)!;
  expect(isPrototypeReplica(replica, task.id, task.project)).toBe(true);
  for (const peerTaskWireVersion of [5, 6]) expect(encodeTask(decided, self, { peerTaskWireVersion }).row).not.toHaveProperty("prototypeReviewReplica");
  const wire = decodeWireRow(encodeTask(decided, self, { peerTaskWireVersion: 7 }).row);
  expect(wire && "prototypeReviewReplica" in wire && wire.prototypeReviewReplica?.rounds[0]?.decision?.answers).toEqual(answers);
  const invalid = structuredClone(replica);
  Object.assign(invalid.rounds[0]!.decision!.answers![1]!, { skipped: false });
  expect(isPrototypeReplica(invalid, task.id, task.project)).toBe(false);
});

test("a replacement round that was answered still crosses the wire as a full row for current and existing peers", () => {
  const variants = [{ number: 1, name: "Compact", description: "Compact", frames: [], videos: [] }];
  const first = { id: `pr_${"d".repeat(32)}`, taskId: task.id, project: task.project, title: "First", createdAt: "2026-10-09T00:00:00Z", source: { conversationId: null }, publicationKey: "first", inputDigest: "one", variants };
  const second = { ...first, id: `pr_${"e".repeat(32)}`, title: "Replacement", createdAt: "2026-10-09T01:00:00Z", publicationKey: "second", inputDigest: "two",
    decision: { chosen: [1], comment: "Go", at: "2026-10-09T02:00:00Z", delivery: { state: "sent" as const, clientMessageId: "second", conversationId: null, text: "answer" } } };
  const answered = { ...task, prototypeReviews: [first, second] };
  const replica = prototypeReviewReplica(answered)!;
  expect(replica.summary).not.toHaveProperty("settledReviewIds");
  expect(isPrototypeReplica(replica, task.id, task.project)).toBe(true);
  for (const peerTaskWireVersion of [6, 7]) {
    const wire = decodeWireRow(encodeTask(answered, self, { peerTaskWireVersion }).row);
    expect(wire).toMatchObject({ id: task.id, text: task.text });
    expect(wire && "prototypeReviewReplica" in wire && wire.prototypeReviewReplica?.rounds.map(round => round.id)).toEqual([first.id, second.id]);
  }
});

test("v9 forwards bound observations and both v8 schemas receive source-free media", () => {
  const lane = "ab12cd34";
  const source = { kind: "checkout" as const, digest: "c".repeat(64), lane, branch: "pipeline/layout-" + lane, revision: "a".repeat(40), tree: "dirty" as const };
  const image = { id: "c".repeat(64), bytes: 42, mime: "image/png" as const, source };
  const original = { ...image, source: { kind: "external" as const } };
  const video = { ...image, mime: "video/webm" as const, source: { kind: "unknown" as const, lane } };
  const round = { id: "pr_" + "d".repeat(32), taskId: task.id, project: task.project, title: "Gallery",
    createdAt: task.createdAt, source: { conversationId: null, pipelineId: lane }, publicationKey: "gallery", inputDigest: "digest",
    variants: [{ number: 1, name: "One", description: "Gallery", frames: [{ image, original, caption: "Pair" }],
      videos: [{ media: video, caption: "Video" }] }] };
  const local = { ...task, prototypeReviews: [round] };
  const replica = prototypeReviewReplica(local)!;
  for (const writer of [local, { ...task, prototypeReviewReplica: replica }]) {
    for (const peerTaskWireVersion of [5, 6, 7, 8, 9]) {
      const row = decodeWireRow(JSON.parse(JSON.stringify(encodeTask(writer, self, { peerTaskWireVersion }).row)));
      if (!row || !("prototypeReviewReplica" in row)) throw new Error("expected review metadata");
      const variant = row.prototypeReviewReplica!.rounds[0]!.variants[0]!;
      const items = [variant.frames[0]!.image, variant.frames[0]!.original!, variant.videos[0]!.media];
      // Inspect the serialized sender output independently. Neither v8
      // validator requires the optional source field.
      if (peerTaskWireVersion <= 8) {
        const sent = encodeTask(writer, self, { peerTaskWireVersion }).row;
        if (!("prototypeReviewReplica" in sent)) throw new Error("expected review");
        const raw = sent.prototypeReviewReplica!.rounds[0]!.variants[0]!;
        for (const media of [raw.frames[0]!.image, raw.frames[0]!.original!, raw.videos[0]!.media])
          expect(Object.hasOwn(media, "source")).toBe(false);
      }
      expect(items.map(item => item.source)).toEqual(peerTaskWireVersion >= 9
        ? [source, original.source, video.source] : [undefined, undefined, undefined]);
      expect(items.every(item => !item.available && item.url === null)).toBe(true);
    }
  }
  const old = structuredClone(replica);
  const oldImage = old.rounds[0]!.variants[0]!.frames[0]!.image;
  Reflect.deleteProperty(oldImage.source!, "digest");
  const oldRow = { ...encodeTask(local, self).row, prototypeReviewReplica: old };
  const migrated = decodeWireRow(oldRow);
  if (!("prototypeReviewReplica" in migrated)) throw new Error("expected historical review");
  expect(migrated.prototypeReviewReplica?.rounds[0]?.variants[0]?.frames[0]?.image.source).toBeUndefined();
  expect(prototypeReviewReplica({ ...task, prototypeReviewReplica: old })).toEqual(migrated.prototypeReviewReplica);
  expect(oldImage.source).toBeDefined();
  Object.assign(oldImage.source!, { path: "untrusted" });
  expect(() => decodeWireRow(oldRow)).toThrow();
  for (const invalid of [{ ...source, digest: "d".repeat(64) }, { ...source, digest: undefined }, { ...source, branch: "private/path" }, { ...source, branch: "pipeline/secret-" + lane },
    { ...source, revision: "HEAD" }, { ...source, tree: "merged" }, { ...source, lane: "a" },
    { ...source, lane: "badcafe0", branch: "pipeline/layout-badcafe0" }, { ...source, reach: true }, { ...source, path: "private" }, { kind: "external", lane }]) {
    const bad = structuredClone(replica);
    Object.assign(bad.rounds[0]!.variants[0]!.frames[0]!.image, { source: invalid });
    expect(isPrototypeReplica(bad, task.id, task.project)).toBe(false);
  }
});
