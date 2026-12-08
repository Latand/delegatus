import { expect, test } from "bun:test";

import { parseRuntimeCommand } from "./commands";
import { structuredContentDigest, type StructuredImageRef } from "./structuredContent";

const IMAGE_REF: StructuredImageRef = {
  sha256: "a".repeat(64),
  mime: "image/png",
  bytes: 67,
};

test("durable replay accepts a legacy colon-delimited idempotency key without widening new command input", () => {
  const legacy = {
    conversationId: "conv-one",
    operationId: "legacy-operation",
    idempotencyKey: "seat-tick:legacy:attempt",
    action: "add",
    binding: { threadId: "thread-one", accountId: null },
    text: "resume the admitted work",
  };
  expect(() => parseRuntimeCommand("native-queue", legacy)).toThrow("idempotencyKey is invalid");
  expect(parseRuntimeCommand("native-queue", legacy, { durableReplay: true })).toMatchObject({
    idempotencyKey: "seat-tick:legacy:attempt",
  });
});

test("dedicated runtime command parsers freeze the Opus request bodies", () => {
  expect(parseRuntimeCommand("send", {
    conversationId: "conv-one",
    text: "continue",
    images: [IMAGE_REF],
    idempotencyKey: "send-one",
    policy: "steer-if-active",
  })).toEqual({
    kind: "send",
    conversationId: "conv-one",
    text: "continue",
    images: [IMAGE_REF],
    contentDigest: structuredContentDigest({ text: "continue", images: [IMAGE_REF] }),
    idempotencyKey: "send-one",
    policy: "steer-if-active",
  });
  expect(parseRuntimeCommand("send", {
    conversationId: "conv-one",
    text: "replace the current turn",
    idempotencyKey: "send-two",
    policy: "interrupt-active",
  })).toMatchObject({ policy: "interrupt-active" });
  expect(parseRuntimeCommand("interrupt", {
    conversationId: "conv-one",
    operationId: "interrupt-one",
  })).toEqual({
    kind: "interrupt",
    conversationId: "conv-one",
    operationId: "interrupt-one",
    idempotencyKey: "interrupt-one",
  });
  expect(parseRuntimeCommand("answer", {
    conversationId: "conv-one",
    attentionId: "attention-one",
    resolution: { option: "allow" },
    operationId: "answer-one",
  })).toEqual({
    kind: "answer",
    conversationId: "conv-one",
    attentionId: "attention-one",
    resolution: { option: "allow" },
    operationId: "answer-one",
    idempotencyKey: "answer-one",
  });
  expect(parseRuntimeCommand("spawn", {
    conversationId: "conv-empty",
    operationId: "spawn-empty",
    engine: "codex",
    cwd: "/repo",
    "prompt": "",
  })).toMatchObject({ kind: "spawn", cwd: "/repo", prompt: "" });
  expect(parseRuntimeCommand("kill", {
    conversationId: "conv-kill",
    operationId: "kill-one",
    sessionKey: { engine: "codex", sessionId: "thread-one" },
  })).toMatchObject({
    kind: "kill",
    sessionKey: { engine: "codex", sessionId: "thread-one" },
  });
  expect(parseRuntimeCommand("reconfigure", {
    conversationId: "conv-reconfigure",
    operationId: "reconfigure-one",
    model: "gpt-5.6-sol",
    effort: "high",
    fast: true,
    accountId: "work",
  })).toEqual({
    kind: "reconfigure",
    conversationId: "conv-reconfigure",
    operationId: "reconfigure-one",
    idempotencyKey: "reconfigure-one",
    model: "gpt-5.6-sol",
    effort: "high",
    fast: true,
    accountId: "work",
  });
});

test("runtime command parsing rejects malformed and oversized bodies", () => {
  expect(() => parseRuntimeCommand("send", { conversationId: "conv-one", text: "", idempotencyKey: "send-one" })).toThrow("message content is required");
  expect(() => parseRuntimeCommand("interrupt", { conversationId: "conv one", operationId: "interrupt-one" })).toThrow("conversationId is invalid");
  expect(() => parseRuntimeCommand("interrupt", { conversationId: "conv-one", operationId: "interrupt-one", turnId: 42 })).toThrow("turnId is invalid");
  expect(() => parseRuntimeCommand("spawn", { conversationId: "conv-one", operationId: "spawn-one", engine: "codex", cwd: "/repo", prompt: "go", accountId: 42 })).toThrow("accountId is invalid");
  expect(() => parseRuntimeCommand("spawn", { conversationId: "conv-one", operationId: "spawn-missing", engine: "codex", cwd: "/repo" })).toThrow("prompt is required");
  expect(() => parseRuntimeCommand("kill", { conversationId: "conv-one", operationId: "kill-missing" })).toThrow("sessionKey is invalid");
  expect(() => parseRuntimeCommand("send", { conversationId: "conv-one", text: "x".repeat(256 * 1024), idempotencyKey: "send-one" })).toThrow("request body exceeds 256 KiB");
});

test("role-memory revisions are accepted only on the staged first-message operation", () => {
  const revision = "a".repeat(64);
  expect(parseRuntimeCommand("send", {
    conversationId: "conv-one", operationId: "spawn_message_launch-one", text: "first message",
    idempotencyKey: "send-one", roleMemoryRevision: revision,
  })).toMatchObject({ operationId: "spawn_message_launch-one", roleMemoryRevision: revision });
  expect(() => parseRuntimeCommand("send", {
    conversationId: "conv-one", operationId: "ordinary-send", text: "message",
    idempotencyKey: "send-two", roleMemoryRevision: revision,
  })).toThrow("role-memory revision is invalid");
  expect(() => parseRuntimeCommand("send", {
    conversationId: "conv-one", operationId: "spawn_message_launch-two", text: "message",
    idempotencyKey: "send-three", roleMemoryRevision: "invalid",
  })).toThrow("role-memory revision is invalid");
  expect(parseRuntimeCommand("spawn", {
    conversationId: "conv-one", operationId: "spawn-launch", engine: "codex", cwd: "/repo", prompt: "first message", roleMemoryRevision: revision,
  })).toMatchObject({ roleMemoryRevision: revision });
});

test("a send may carry a per-turn runtime settings snapshot (issue #390 §10)", () => {
  // Explicit fields survive normalized; the model reuses the CLI-argument
  // bounds and the effort lowercases to its CLI token.
  expect(parseRuntimeCommand("send", {
    conversationId: "conv-one",
    text: "continue",
    idempotencyKey: "send-runtime",
    runtime: { model: " gpt-5.6-sol ", effort: "Ultra", fast: true },
  })).toMatchObject({ runtime: { model: "gpt-5.6-sol", effort: "ultra", fast: true } });
  // A sparse snapshot keeps only the selected fields; an empty object is
  // dropped entirely so absent = today's behavior stays byte-identical.
  expect(parseRuntimeCommand("send", {
    conversationId: "conv-one",
    text: "continue",
    idempotencyKey: "send-runtime-sparse",
    runtime: { effort: "high" },
  })).toMatchObject({ runtime: { effort: "high" } });
  const bare = parseRuntimeCommand("send", {
    conversationId: "conv-one",
    text: "continue",
    idempotencyKey: "send-runtime-empty",
    runtime: {},
  });
  expect("runtime" in bare).toBe(false);
  // Malformed snapshots reject as client errors.
  expect(() => parseRuntimeCommand("send", {
    conversationId: "conv-one", text: "x", idempotencyKey: "k1", runtime: "fast",
  })).toThrow("runtime settings are invalid");
  expect(() => parseRuntimeCommand("send", {
    conversationId: "conv-one", text: "x", idempotencyKey: "k2", runtime: { effort: "not a tier!" },
  })).toThrow("runtime effort is invalid");
  expect(() => parseRuntimeCommand("send", {
    conversationId: "conv-one", text: "x", idempotencyKey: "k3", runtime: { model: "terra\n--help" },
  })).toThrow();
});

test("runtime command parsing admits image-only content with a canonical digest", () => {
  const command = parseRuntimeCommand("send", {
    conversationId: "conv-images",
    text: "",
    images: [IMAGE_REF],
    idempotencyKey: "send-images",
  });

  expect(command).toEqual({
    kind: "send",
    conversationId: "conv-images",
    text: "",
    images: [IMAGE_REF],
    contentDigest: structuredContentDigest({ text: "", images: [IMAGE_REF] }),
    idempotencyKey: "send-images",
  });
  expect(() => parseRuntimeCommand("send", {
    conversationId: "conv-images",
    text: "same text",
    images: [{ ...IMAGE_REF, sha256: "../escape" }],
    idempotencyKey: "send-images-invalid",
  })).toThrow("images are invalid");
});


test("steer-or-queue accepts a next-turn fence and refuses a named turn", () => {
  const request = { conversationId: "conversation_fixture", idempotencyKey: "steer-first", text: "agent note", policy: "steer-or-queue" };
  expect(parseRuntimeCommand("send", request)).toMatchObject({policy: "steer-or-queue"});
  expect(parseRuntimeCommand("send", {...request, turnId: null})).toMatchObject({ policy: "steer-or-queue", turnId: null });
  expect(() => parseRuntimeCommand("send", {...request, turnId: "turn-fixture"})).toThrow("next-turn fence on send");
  expect(() => parseRuntimeCommand("steer", {...request, turnId: null})).toThrow("next-turn fence on send");
});


test("automatic kill preserves its idle fence and rejects malformed conditions", () => {
  const command = { conversationId: "conversation-one", operationId: "retire-one",
    sessionKey: { engine: "codex", sessionId: "generation-one" } };
  expect(parseRuntimeCommand("kill", { ...command, onlyIfIdle: { revision: 4, writerClaim: "owner:1" } }))
    .toMatchObject({ onlyIfIdle: { revision: 4, writerClaim: "owner:1" } });
  expect(parseRuntimeCommand("kill", { ...command, onlyIfIdle: {
    revision: 4, writerClaim: "released-session", releasedSession: true,
  } })).toMatchObject({ onlyIfIdle: { revision: 4, writerClaim: "released-session", releasedSession: true } });
  for (const onlyIfIdle of [null, {}, true, { revision: 0, writerClaim: "owner:1" },
    { revision: 4, writerClaim: "" }, { revision: "4", writerClaim: "owner:1" }]) {
    expect(() => parseRuntimeCommand("kill", { ...command, onlyIfIdle })).toThrow();
  }
});


test("automatic continuation parsing retains its idle fence and refuses unsafe policies", () => {
  const body = { conversationId: "conversation-one", idempotencyKey: "automatic", text: "continue", policy: "queue", turnId: null,
    onlyIfIdle: { revision: 3, writerClaim: "fixture:1" } };
  expect(parseRuntimeCommand("send", body)).toMatchObject({ onlyIfIdle: body.onlyIfIdle, turnId: null, policy: "queue" });
  for (const patch of [{ policy: "interrupt-active" }, { turnId: "operator-turn" }, { turnId: undefined },
    { onlyIfIdle: { revision: 0, writerClaim: "fixture:1" } }, { onlyIfIdle: null }]) {
    expect(() => parseRuntimeCommand("send", { ...body, ...patch })).toThrow();
  }
  expect(() => parseRuntimeCommand("steer", body)).toThrow();
});


test("provider recovery authority requires a valid idle-only kill", () => {
  const providerRecovery = { pipelineId: "pipeline-fixture", stageId: "builder", attempt: 1, turnTs: 42, controlGeneration: null,
    launchId: "launch-fixture", sessionId: "session-fixture", transcriptPath: "/sessions/fixture.jsonl" };
  const command = { conversationId: "conversation_fixture", idempotencyKey: "retire-fixture", sessionKey: { engine: "codex", sessionId: "fixture" },
    onlyIfIdle: { revision: 1, writerClaim: "fixture:1" }, providerRecovery };
  expect(parseRuntimeCommand("kill", command)).toMatchObject({ providerRecovery });
  expect(parseRuntimeCommand("kill", { ...command, providerRecovery }))
    .toMatchObject({ providerRecovery });
  expect(() => parseRuntimeCommand("kill", { ...command, onlyIfIdle: undefined })).toThrow();
  for (const invalid of [null, {}, { ...providerRecovery, attempt: 0 }, { ...providerRecovery, attempt: 1.5 },
    { ...providerRecovery, turnTs: 0 }, { ...providerRecovery, turnTs: Infinity },
    { ...providerRecovery, pipelineId: "" }, { ...providerRecovery, stageId: "bad id" },
    { ...providerRecovery, controlGeneration: undefined }, { ...providerRecovery, controlGeneration: "" },
    { ...providerRecovery, launchId: null }, { ...providerRecovery, launchId: "bad id" },
    { ...providerRecovery, sessionId: "bad id" }, { ...providerRecovery, transcriptPath: "" },
    { ...providerRecovery, transcriptPath: "x".repeat(4097) }]) {
    expect(() => parseRuntimeCommand("kill", { ...command, providerRecovery: invalid })).toThrow();
  }
});


test("kill cohorts survive parsing and reject malformed operation identifiers", () => {
  const command = { conversationId: "conv-cohort", operationId: "kill-cohort", sessionKey: { engine: "codex", sessionId: "session-cohort" } };
  expect(parseRuntimeCommand("kill", { ...command, pendingSendIds: ["send-before", "send-before"] }))
    .toMatchObject({ pendingSendIds: ["send-before"] });
  for (const pendingSendIds of [null, "send-before", [null], [""], ["x".repeat(201)]]) {
    expect(() => parseRuntimeCommand("kill", { ...command, pendingSendIds })).toThrow("pending send cohort is invalid");
  }
});
