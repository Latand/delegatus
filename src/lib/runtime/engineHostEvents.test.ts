import { RuntimeJournal } from "@/runtime-host/journal";
import { HostEventWindow, runtimeEventsAfter } from "./hostEventWindow";
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { assertRuntimeEvent } from "./contracts";
import { streamingVoiceDelivery } from "./voiceDelivery";
import type { RuntimeEvent } from "./engineHost";
import { coalesceReadyEngineDeltas, createEngineHostLedgerProjection, projectEngineHostEvent, type CoalescedEngineEvent } from "./engineHostEvents";
import { FileRuntimeEventStore } from "./eventStore";
import { redactMediaProjection } from "@/lib/externalRelay/mediaPrivacy";
import { normalizeRuntimeLiveTurn, projectRuntimeLiveTurnItem, runtimeLiveTurnItems } from "./liveTurn";

describe("projectEngineHostEvent", () => {
  test("an oversized question structure is visible without incomplete answer controls", () => {
    const projected = projectEngineHostEvent("conversation_one", "codex:thread-one", {
      kind: "attention", id: "large-question", method: "item/tool/requestUserInput", seq: 1,
      attention: { questions: Array.from({ length: 100 }, (_, i) => ({ id: `question-${i}`, question: "q".repeat(512),
        options: [{ label: "a".repeat(256), description: "d".repeat(256) }] })) },
    })!;
    expect(() => assertRuntimeEvent(projected)).not.toThrow();
    expect(projected.payload).toMatchObject({ kind: "question", unowned: true, request: { detail: expect.stringContaining("callback remains pending") } });
    expect(projected.payload.request).not.toHaveProperty("questions");
    expect(projected.payload.request).not.toHaveProperty("protocol");
  });
  test("routes legacy Codex command and patch requests by exact method", () => {
    for (const method of ["execCommandApproval", "applyPatchApproval"]) {
      const projected = projectEngineHostEvent("conversation_one", "codex:thread-one", {
        kind: "attention", id: "request-one", method, attention: { command: "echo approved" }, seq: 1,
      });
      expect(projected).toMatchObject({ payload: { kind: "approval" } });
    }
  });
  test("projects a Codex user-input request into a question card", () => {
    const projected = projectEngineHostEvent("conversation_one", "codex:thread-one", {
      kind: "attention",
      id: "attention-one",
      method: "item/tool/requestUserInput",
      attention: {
        turnId: "turn-one",
        questions: [{ id: "choice", header: "Choose", question: "Continue?", options: [{ label: "Yes", description: "Proceed" }] }],
      },
      seq: 7,
    });

    expect(projected).toMatchObject({
      kind: "attention",
      producer: { eventKey: "engine-host:codex:thread-one:7" },
      payload: {
        id: "attention-one",
        conversationId: "conversation_one",
        kind: "question",
        state: "open",
        turnId: "turn-one",
        request: { question: { header: "Choose", prompt: "Continue?", options: [{ label: "Yes", description: "Proceed" }] } },
      },
    });
  });

  test("projects a Claude safety-check permission with its command and the engine's reason (#2215)", () => {
    const projected = projectEngineHostEvent("conversation_one", "claude:session-one", {
      kind: "attention",
      id: "request-1",
      method: "can_use_tool",
      attention: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "rm -rf $R/*.json", description: "Clear the scratch tree" },
        decision_reason: "Dangerous rm operation on possibly-empty variable path: $R/*.json",
        decision_reason_type: "safetyCheck",
        classifier_approvable: false,
      },
      seq: 3,
    });
    expect(projected).toMatchObject({
      kind: "attention",
      payload: {
        kind: "permission",
        request: {
          tool: "Bash",
          command: "rm -rf $R/*.json",
          detail: "Dangerous rm operation on possibly-empty variable path: $R/*.json",
          protocol: { engine: "claude", method: "can_use_tool" },
        },
      },
    });
  });

  test("projects Claude AskUserQuestion into a question card", () => {
    const projected = projectEngineHostEvent("conversation_two", "claude:session-one", {
      kind: "attention",
      id: "attention-two",
      method: "control_request",
      attention: {
        request_id: "attention-two",
        tool_name: "AskUserQuestion",
        input: { questions: [
          { header: "Scope", question: "Which scope?", options: [{ label: "Small", description: "Focused" }] },
          { header: "Checks", question: "Which checks?", options: [{ label: "Tests", description: "Run tests" }], multiSelect: true },
        ] },
      },
      seq: 9,
    });

    expect(projected?.payload).toMatchObject({
      kind: "question",
      request: { tool: "AskUserQuestion", question: { header: "Scope", prompt: "Which scope?" } },
    });
    expect((projected?.payload.request as { questions?: unknown[] }).questions).toHaveLength(2);
  });

  test("keeps turn lifecycle payloads aligned with the runtime journal", () => {
    expect(projectEngineHostEvent("conversation_three", "codex:thread-two", {
      kind: "turn-ended",
      turnId: "turn-two",
      status: "interrupted",
      seq: 11,
    })).toMatchObject({
      kind: "turn-ended",
      payload: { conversationId: "conversation_three", turnId: "turn-two", outcome: "interrupted" },
    });
  });

  test("attention resolutions carry the attentionId every reducer keys on (#765)", () => {
    /* The journal prunes by `payload.attentionId` and the client store reads
       the same field; a payload carrying only `id` retired the card nowhere. */
    expect(projectEngineHostEvent("conversation_four", "claude:session-two", {
      kind: "attention-resolved",
      id: "attention-four",
      resolution: "server-resolved",
      seq: 13,
    })).toMatchObject({
      kind: "attention-resolved",
      payload: { attentionId: "attention-four", id: "attention-four", conversationId: "conversation_four", state: "resolved" },
    });
  });

  test("a turn-ended resolution retires the question as cancelled, not answered (#765)", () => {
    expect(projectEngineHostEvent("conversation_five", "claude:session-three", {
      kind: "attention-resolved",
      id: "attention-five",
      resolution: "turn-ended",
      seq: 17,
    })).toMatchObject({
      kind: "attention-resolved",
      payload: { attentionId: "attention-five", state: "cancelled", resolution: "turn-ended" },
    });
  });

  test("projects the full terminal assistant response separately from the bounded UI item", () => {
    const text = `${"🙂界".repeat(40_000)}\n`;
    const projected = projectEngineHostEvent("conversation_voice", "codex:thread-voice", {
      kind: "item",
      turnId: "turn-voice",
      item: { type: "agentMessage", id: "response-voice", text },
      phase: "completed",
      seq: 12,
    });

    expect(projected?.payload.item).toEqual({
      truncated: true,
      id: "response-voice",
      type: "agentMessage",
    });
    expect(projected?.payload.voiceResponse).toEqual({
      responseId: "response-voice",
      text,
    });
    expect(new TextEncoder().encode((projected?.payload.voiceResponse as { text: string }).text).length)
      .toBeGreaterThan(64 * 1024);
  });

  test("issue 1100: an oversized Claude tool call keeps its call identity and bounded arguments", () => {
    const content = "line of generated source\n".repeat(2_000);
    const projected = projectEngineHostEvent("conversation_tools", "claude:session-tools", {
      kind: "item",
      turnId: "turn-tools",
      item: {
        type: "assistant",
        uuid: "uuid-big-write",
        message: { id: "msg_big", role: "assistant", content: [
          { type: "text", text: "Writing the file now." },
          { type: "tool_use", id: "toolu_write", name: "Write", input: { file_path: "/repo/src/generated.ts", content } },
        ] },
      },
      phase: "completed",
      seq: 21,
    });
    const item = projected?.payload.item as Record<string, unknown>;
    expect(item).toMatchObject({ truncated: true, type: "assistant", uuid: "uuid-big-write", message: { id: "msg_big", role: "assistant" } });
    const blocks = (item.message as { content: Array<Record<string, unknown>> }).content;
    /* Prose is dropped — the streamed deltas already carry the text and a
       clipped authoritative body must not overwrite them; the call stays. */
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ type: "tool_use", id: "toolu_write", name: "Write", input: { file_path: "/repo/src/generated.ts" } });
    expect([...String((blocks[0]!.input as Record<string, unknown>).content)].length).toBeLessThanOrEqual(256);
    expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThanOrEqual(8 * 1024);
  });

  test("issue 1100 review: an oversized Claude message keeps EVERY tool call and result identity past the 16th block, end to end", () => {
    /* 24 parallel calls with large inputs in ONE message: bounded arguments do
       not fit 8 KiB, so the projection falls back to identity-only calls — and
       every one of them reaches the live turn as a row that says its arguments
       were omitted. */
    const calls = Array.from({ length: 24 }, (_, index) => ({
      type: "tool_use", id: `toolu_many_${index}`, name: index % 2 ? "Read" : "Bash",
      input: { command: `echo ${index} && ${"x".repeat(600)}`, file_path: `/repo/file-${index}.ts` },
    }));
    const projected = projectEngineHostEvent("conversation_tools", "claude:session-tools", {
      kind: "item",
      turnId: "turn-tools",
      item: { type: "assistant", uuid: "uuid-many", message: { id: "msg_many", role: "assistant", content: [{ type: "text", text: "Fanning out." }, ...calls] } },
      phase: "completed",
      seq: 31,
    });
    const item = projected?.payload.item as Record<string, unknown>;
    expect(item.truncated).toBeTrue();
    const blocks = (item.message as { content: Array<Record<string, unknown>>; omittedToolCalls?: number }).content;
    expect(blocks.map((block) => block.id)).toEqual(calls.map((call) => call.id));
    expect((item.message as { omittedToolCalls?: number }).omittedToolCalls).toBeUndefined();
    expect(blocks.every((block) => block.inputOmitted === true)).toBeTrue();
    expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThanOrEqual(8 * 1024);
    const rows = runtimeLiveTurnItems(projectRuntimeLiveTurnItem(null, "turn-tools", item, "completed", "2026-08-23T09:00:00.000Z"));
    expect(rows.filter((row) => row.tool).map((row) => row.itemId)).toEqual(calls.map((call) => call.id));
    expect(rows.filter((row) => row.tool).every((row) => row.tool?.argsOmitted === true && row.tool.status === "run")).toBeTrue();

    /* Their 24 results in one user message (beyond the old 16-block cut): every
       call id survives with its outcome, so every row settles. */
    const results = projectEngineHostEvent("conversation_tools", "claude:session-tools", {
      kind: "item",
      turnId: "turn-tools",
      item: {
        type: "user", uuid: "uuid-many-results",
        message: { role: "user", content: calls.map((call, index) => ({
          type: "tool_result", tool_use_id: call.id, is_error: index === 23, content: "z".repeat(2_000),
        })) },
      },
      phase: "completed",
      seq: 32,
    });
    const resultBlocks = ((results?.payload.item as { message: { content: Array<Record<string, unknown>> } }).message.content);
    expect(resultBlocks).toHaveLength(24);
    expect(resultBlocks[23]).toEqual({ type: "tool_result", tool_use_id: "toolu_many_23", is_error: true });
    expect(JSON.stringify(results)).not.toContain("zzzz");
    let live = projectRuntimeLiveTurnItem(null, "turn-tools", item, "completed", "2026-08-23T09:00:00.000Z");
    live = projectRuntimeLiveTurnItem(live, "turn-tools", results?.payload.item, "completed", "2026-08-23T09:00:01.000Z");
    const settled = runtimeLiveTurnItems(live).filter((row) => row.tool);
    expect(settled).toHaveLength(24);
    expect(settled.map((row) => row.tool?.status)).toEqual([...Array.from({ length: 23 }, () => "ok" as const), "err" as const]);
  });

  test("issue 1100 review: 20 calls oversized by one large input keep all 20 rows WITH arguments (the reviewer's probe)", () => {
    const calls = Array.from({ length: 20 }, (_, index) => ({
      type: "tool_use", id: `toolu_probe_${index}`, name: index === 0 ? "Write" : "Bash",
      input: index === 0 ? { file_path: "/repo/big.ts", content: "w".repeat(20_000) } : { command: `echo ${index}` },
    }));
    const projected = projectEngineHostEvent("conversation_tools", "claude:session-tools", {
      kind: "item",
      turnId: "turn-tools",
      item: { type: "assistant", uuid: "uuid-probe", message: { id: "msg_probe", role: "assistant", content: calls } },
      phase: "completed",
      seq: 34,
    });
    const item = projected?.payload.item as Record<string, unknown>;
    expect(item.truncated).toBeTrue();
    expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThanOrEqual(8 * 1024);
    const rows = runtimeLiveTurnItems(projectRuntimeLiveTurnItem(null, "turn-tools", item, "completed", "2026-08-23T09:00:00.000Z")).filter((row) => row.tool);
    expect(rows).toHaveLength(20);
    expect(rows.map((row) => row.itemId)).toEqual(calls.map((call) => call.id));
    expect(rows.every((row) => !row.tool?.argsOmitted)).toBeTrue();
    expect(rows[5]?.tool?.args).toEqual({ command: "echo 5" });
    expect(String(rows[0]?.tool?.args.content).length).toBeLessThanOrEqual(256);
  });

  test("issue 1100 review: when even the identities overflow, the dropped tail is counted and the live turn shows the omission", () => {
    /* Pathological: hundreds of calls whose ids alone exceed the 8 KiB item
       bound. The leading identities that fit survive in order; the rest are
       counted on the message rather than silently lost. */
    const calls = Array.from({ length: 400 }, (_, index) => ({
      type: "tool_use", id: `toolu_flood_${String(index).padStart(4, "0")}_${"i".repeat(40)}`, name: "Read", input: { file_path: `/repo/${index}.ts` },
    }));
    const projected = projectEngineHostEvent("conversation_tools", "claude:session-tools", {
      kind: "item",
      turnId: "turn-tools",
      item: { type: "assistant", uuid: "uuid-flood", message: { id: "msg_flood", role: "assistant", content: calls } },
      phase: "completed",
      seq: 33,
    });
    const item = projected?.payload.item as Record<string, unknown>;
    const message = item.message as { content: Array<Record<string, unknown>>; omittedToolCalls?: number };
    expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThanOrEqual(8 * 1024);
    expect(message.content.length).toBeGreaterThan(0);
    expect(message.content.length).toBeLessThan(400);
    expect(message.omittedToolCalls).toBe(400 - message.content.length);
    expect(message.content.map((block) => block.id)).toEqual(calls.slice(0, message.content.length).map((call) => call.id));
    let live = projectRuntimeLiveTurnItem(null, "turn-tools", item, "completed", "2026-08-23T09:00:00.000Z");
    /* A replayed item (refresh / journal replay) must not stack a second marker. */
    live = projectRuntimeLiveTurnItem(live, "turn-tools", item, "completed", "2026-08-23T09:00:00.000Z");
    const rows = runtimeLiveTurnItems(live);
    const omission = rows.filter((row) => !row.tool && (row.omittedItems ?? 0) > 0);
    expect(omission).toHaveLength(1);
    expect(omission[0]?.omittedItems).toBe(message.omittedToolCalls);
    /* Explicit accounting across the whole bounded window: rows shown plus
       rows declared omitted equals the calls the message issued — the 544
       descriptor bound folds the oldest rows into the same count. */
    const shownTools = rows.filter((row) => row.tool).length;
    const foldedAway = rows.reduce((total, row) => total + (row.tool ? 0 : (row.omittedItems ?? 0)), 0);
    expect(shownTools + foldedAway).toBe(400);
  });

  test("issue 1100 review: an oversized result batch cannot leave calls running — retained results settle their rows, omitted outcomes settle as `unknown`, a dropped failure never reads as ok (the reviewer's 400-result probe)", () => {
    const at = (second: number) => `2026-08-23T09:00:${String(second).padStart(2, "0")}.000Z`;
    const calls = Array.from({ length: 400 }, (_, index) => ({
      type: "tool_use", id: `toolu_batch_${String(index).padStart(4, "0")}_${"i".repeat(40)}`, name: "Read", input: { file_path: `/repo/${index}.ts` },
    }));
    /* 400 calls issued across 16 ordinary messages: every call is a running row. */
    let live = null as ReturnType<typeof projectRuntimeLiveTurnItem>;
    for (let message = 0; message < 16; message += 1) {
      const projected = projectEngineHostEvent("conversation_tools", "claude:session-tools", {
        kind: "item",
        turnId: "turn-tools",
        item: { type: "assistant", uuid: `uuid-batch-${message}`, message: { id: `msg_batch_${message}`, role: "assistant", content: calls.slice(message * 25, message * 25 + 25) } },
        phase: "completed",
        seq: 100 + message,
      });
      live = projectRuntimeLiveTurnItem(live, "turn-tools", projected?.payload.item, "completed", at(message));
    }
    expect(runtimeLiveTurnItems(live).filter((row) => row.tool)).toHaveLength(400);
    expect(runtimeLiveTurnItems(live).every((row) => !row.tool || row.tool.status === "run")).toBeTrue();

    /* ONE user message with all 400 results, each with a body: the identities
       alone overflow the item bound, so the leading results survive and the
       trailing ones — the last call's failure among them — are counted. */
    const results = projectEngineHostEvent("conversation_tools", "claude:session-tools", {
      kind: "item",
      turnId: "turn-tools",
      item: {
        type: "user", uuid: "uuid-batch-results",
        message: { role: "user", content: calls.map((call, index) => ({
          type: "tool_result", tool_use_id: call.id, is_error: index === 5 || index === 399, content: "z".repeat(2_000),
        })) },
      },
      phase: "completed",
      seq: 120,
    });
    const item = results?.payload.item as Record<string, unknown>;
    const message = item.message as { content: Array<Record<string, unknown>>; omittedToolResults?: number };
    expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThanOrEqual(8 * 1024);
    expect(JSON.stringify(item)).not.toContain("zzzz");
    expect(message.content.length).toBeGreaterThan(0);
    expect(message.content.length).toBeLessThan(400);
    expect(message.omittedToolResults).toBe(400 - message.content.length);

    live = projectRuntimeLiveTurnItem(live, "turn-tools", item, "completed", at(20));
    /* Replay of the same bounded message must not change anything. */
    const once = JSON.stringify(live);
    live = projectRuntimeLiveTurnItem(live, "turn-tools", item, "completed", at(20));
    expect(JSON.stringify(live)).toBe(once);

    const rows = runtimeLiveTurnItems(live).filter((row) => row.tool);
    expect(rows).toHaveLength(400);
    expect(rows.filter((row) => row.tool?.status === "run")).toHaveLength(0);
    const kept = message.content.length;
    /* Retained results carry their real outcome, in order. */
    expect(rows.slice(0, kept).map((row) => row.tool?.status)).toEqual(calls.slice(0, kept).map((_, index) => (index === 5 ? "err" : "ok")));
    /* Every omitted outcome is accounted on its own row: exactly the count the
       message declared, none of them claiming success — the dropped failure of
       the last call included. */
    const unknown = rows.filter((row) => row.tool?.status === "unknown");
    expect(unknown).toHaveLength(message.omittedToolResults!);
    expect(rows.slice(kept).every((row) => row.tool?.status === "unknown")).toBeTrue();
    expect(rows.at(-1)?.itemId).toBe(calls[399]!.id);
    expect(rows.at(-1)?.tool?.status).toBe("unknown");
    expect(unknown.every((row) => row.completedAt === at(20))).toBeTrue();
    /* The snapshot keeps the distinction. */
    const restored = runtimeLiveTurnItems(normalizeRuntimeLiveTurn(JSON.parse(JSON.stringify(live)))).filter((row) => row.tool);
    expect(restored.map((row) => row.tool?.status)).toEqual(rows.map((row) => row.tool?.status));
  });

  test("issue 1100 review: an oversized FAILED Codex tool keeps its terminal outcome, so the live row is an error", () => {
    const at = "2026-08-23T09:00:00.000Z";
    const mcp = projectEngineHostEvent("conversation_tools", "codex:thread-tools", {
      kind: "item",
      turnId: "turn-tools",
      item: {
        type: "mcpToolCall", id: "call_mcp_fail", server: "viewer", tool: "get_pipeline", arguments: { pipelineId: "p1" },
        status: "completed", error: { message: "pipeline not found", detail: "d".repeat(2_000) }, result: "r".repeat(12_000),
      },
      phase: "completed",
      seq: 41,
    });
    const mcpItem = mcp?.payload.item as Record<string, unknown>;
    expect(mcpItem).toMatchObject({ truncated: true, id: "call_mcp_fail", type: "mcpToolCall", server: "viewer", tool: "get_pipeline" });
    expect(typeof mcpItem.error).toBe("string");
    expect(JSON.stringify(mcpItem)).not.toContain("rrrr");
    expect(runtimeLiveTurnItems(projectRuntimeLiveTurnItem(null, "turn-tools", mcpItem, "completed", at))[0]?.tool).toMatchObject({ name: "mcp__viewer__get_pipeline", status: "err" });

    const dynamic = projectEngineHostEvent("conversation_tools", "codex:thread-tools", {
      kind: "item",
      turnId: "turn-tools",
      item: { type: "dynamicToolCall", id: "call_dyn_fail", tool: "lint", arguments: { files: ["a.ts"] }, status: "completed", success: false, contentItems: "c".repeat(12_000) },
      phase: "completed",
      seq: 42,
    });
    const dynamicItem = dynamic?.payload.item as Record<string, unknown>;
    expect(dynamicItem).toMatchObject({ truncated: true, id: "call_dyn_fail", success: false });
    expect(runtimeLiveTurnItems(projectRuntimeLiveTurnItem(null, "turn-tools", dynamicItem, "completed", at))[0]?.tool).toMatchObject({ name: "lint", status: "err" });

    const image = projectEngineHostEvent("conversation_tools", "codex:thread-tools", {
      kind: "item",
      turnId: "turn-tools",
      item: { type: "imageGeneration", id: "call_img_fail", status: "completed", failure: "content policy", revisedPrompt: "p".repeat(12_000) },
      phase: "completed",
      seq: 43,
    });
    const imageItem = image?.payload.item as Record<string, unknown>;
    expect(imageItem).toMatchObject({ truncated: true, id: "call_img_fail", failure: "content policy" });
    expect(runtimeLiveTurnItems(projectRuntimeLiveTurnItem(null, "turn-tools", imageItem, "completed", at))[0]?.tool).toMatchObject({ name: "imagegen", status: "err" });

    /* A successful oversized call stays a success. */
    const ok = projectEngineHostEvent("conversation_tools", "codex:thread-tools", {
      kind: "item",
      turnId: "turn-tools",
      item: { type: "mcpToolCall", id: "call_mcp_ok", server: "viewer", tool: "list_tasks", status: "completed", result: "r".repeat(12_000) },
      phase: "completed",
      seq: 44,
    });
    expect(runtimeLiveTurnItems(projectRuntimeLiveTurnItem(null, "turn-tools", ok?.payload.item, "completed", at))[0]?.tool).toMatchObject({ status: "ok" });
  });

  test("native dynamic tool content previews retain the ledger and project the same failed tool", () => {
    const original: RuntimeEvent = {
      kind: "item", turnId: "turn-native-tool", phase: "completed", seq: 51,
      item: {
        type: "dynamicToolCall", id: "call_dynamic_large", tool: "gate_check", status: "completed", success: false,
        contentItems: [{ type: "inputText", text: "x".repeat(65_536) }],
      },
    };
    const originalJson = JSON.stringify(original);
    const originalTextBytes = Buffer.byteLength("x".repeat(65_536));
    const window = new HostEventWindow();
    window.append(original);

    expect(JSON.stringify(original)).toBe(originalJson);
    expect(window.heapAttribution().trimmedEvents).toBe(1);
    const retained = window.events[0]!;
    const retainedItem = retained.kind === "item" ? retained.item as Record<string, unknown> : {};
    const contentItems = retainedItem.contentItems as { type: string; text: string }[];
    expect(contentItems[0]!.text).toContain(`[truncated; original UTF-8 bytes: ${originalTextBytes}; full text in transcript]`);
    expect(Buffer.byteLength(JSON.stringify(retained))).toBeLessThan(Buffer.byteLength(originalJson));
    expect(runtimeEventsAfter(window.events, 50, () => [original])).toEqual([retained]);

    const projected = projectEngineHostEvent("conversation_dynamic_tool", "codex:thread-dynamic-tool", retained)!;
    expect(projected.producer).toEqual({ kind: "codex-app-server", eventKey: "engine-host:codex:thread-dynamic-tool:51" });
    const live = projectRuntimeLiveTurnItem(null, "turn-native-tool", projected.payload.item, "completed", "2026-11-12T00:00:00.000Z");
    expect(runtimeLiveTurnItems(live).find(row => row.tool)).toMatchObject({
      itemId: "call_dynamic_large", tool: { name: "gate_check", status: "err" },
    });
  });

  test("issue 1100: an oversized Codex tool item keeps id, status and a clipped command, never its output", () => {
    const projected = projectEngineHostEvent("conversation_tools", "codex:thread-tools", {
      kind: "item",
      turnId: "turn-tools",
      item: {
        type: "commandExecution",
        id: "call_big",
        command: "cat huge.log",
        cwd: "/repo",
        status: "completed",
        exitCode: 0,
        aggregatedOutput: "x".repeat(20_000),
      },
      phase: "completed",
      seq: 22,
    });
    expect(projected?.payload.item).toEqual({
      truncated: true,
      id: "call_big",
      type: "commandExecution",
      exitCode: 0,
      status: "completed",
      command: "cat huge.log",
      cwd: "/repo",
    });
    /* A result message of many tool_results stays identity-only as well. */
    const results = projectEngineHostEvent("conversation_tools", "claude:session-tools", {
      kind: "item",
      turnId: "turn-tools",
      item: {
        type: "user",
        uuid: "uuid-results",
        message: { role: "user", content: Array.from({ length: 40 }, (_, index) => ({
          type: "tool_result", tool_use_id: `toolu_${index}`, is_error: index % 2 === 1, content: "y".repeat(1_000),
        })) },
      },
      phase: "completed",
      seq: 23,
    });
    const blocks = ((results?.payload.item as { message: { content: unknown[] } }).message.content);
    expect(blocks).toHaveLength(40);
    expect(blocks[1]).toEqual({ type: "tool_result", tool_use_id: "toolu_1", is_error: true });
    expect(JSON.stringify(results)).not.toContain("yyyy");
  });

  test("projects an early semantic chunk and lets an explicit terminal override suppress replay", () => {
    const delivery = streamingVoiceDelivery({
      sourceTurnId: "turn-stream",
      chunkIndex: 0,
      startOffset: 0,
      endOffset: 19,
      text: "substantial phrase ",
    });
    expect(projectEngineHostEvent("conversation_voice", "codex:thread-voice", {
      kind: "voice-chunk",
      turnId: "turn-stream",
      delivery,
      seq: 13,
    })).toMatchObject({
      kind: "voice-chunk",
      payload: { conversationId: "conversation_voice", turnId: "turn-stream", voiceDelivery: delivery },
    });
    expect(projectEngineHostEvent("conversation_voice", "codex:thread-voice", {
      kind: "item",
      turnId: "turn-stream",
      item: { type: "agentMessage", id: "response-stream", text: "substantial phrase " },
      phase: "completed",
      voiceResponse: null,
      seq: 14,
    })?.payload.voiceResponse).toBeUndefined();
  });

  test("projects durable receiver acknowledgement onto the pending session delivery", () => {
    expect(projectEngineHostEvent("conversation_voice", "codex:thread-voice", {
      kind: "realtime-delivery-acknowledged",
      deliveryId: "voice-delivery-one",
      digest: "digest-one",
      seq: 13,
    })).toMatchObject({
      kind: "voice-delivery-acknowledged",
      payload: {
        conversationId: "conversation_voice",
        deliveryId: "voice-delivery-one",
        digest: "digest-one",
      },
    });
  });

  test("does not retain canonical voice payloads for Claude sessions that cannot open Live Mode", () => {
    const projected = projectEngineHostEvent("conversation_claude", "claude:session-one", {
      kind: "item",
      turnId: "turn-claude",
      item: { type: "assistant", id: "response-claude", text: "completed" },
      phase: "completed",
      seq: 14,
    });
    expect(projected?.payload.voiceResponse).toBeUndefined();
  });
});

/** The attach contract of a structured host: events already produced resolve
    at once, later ones wake the reader when they arrive. */
function hostStream() {
  const queue: RuntimeEvent[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  const iterator = (async function* () {
    while (true) {
      const event = queue.shift();
      if (event) { yield event; continue; }
      if (ended) return;
      await new Promise<void>((resolve) => { wake = resolve; });
      wake = null;
    }
  })();
  return {
    iterator,
    push(...events: RuntimeEvent[]) { queue.push(...events); wake?.(); },
    end() { ended = true; wake?.(); },
  };
}

describe("coalesceReadyEngineDeltas", () => {
  const delta = (seq: number, text: string, turnId = "turn-final"): Extract<RuntimeEvent, { kind: "delta" }> => ({ kind: "delta", turnId, text, seq });

  test("a long final answer reaches the journal in a few appends and its turn end follows at once", async () => {
    // The observed answer: about 6 000 deltas of five characters, all produced
    // before the pump had appended a tenth of them.
    const words = Array.from({ length: 6_000 }, (_, index) => `w${String(index).padStart(3, "0")} `);
    const stream = hostStream();
    stream.push(...words.map((text, index) => delta(index + 1, text)));
    stream.push({ kind: "turn-ended", turnId: "turn-final", status: "completed", seq: 6_001 });
    stream.end();
    const appended: NonNullable<ReturnType<typeof projectEngineHostEvent>>[] = [];
    const events = coalesceReadyEngineDeltas(stream.iterator);
    while (true) {
      const next = await events.next();
      if (next.done) break;
      appended.push(projectEngineHostEvent("conversation_final", "codex:thread-final", next.value)!);
      // Each append is a socket round trip to the runtime host.
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    const deltas = appended.filter((event) => event.kind === "delta");
    expect(deltas.length).toBeLessThanOrEqual(5);
    expect(deltas.map((event) => event.payload.text).join("")).toBe(words.join(""));
    for (const event of deltas) {
      expect(Buffer.byteLength(String(event.payload.text))).toBeLessThanOrEqual(8 * 1024);
      expect(event.foldedTextLengths!.reduce((total, length) => total + length, 0)).toBe(String(event.payload.text).length);
    }
    // Each append names the last sequence it folded, so the journal's producer
    // cursor still resumes after exactly the events it holds.
    expect(deltas.at(-1)!.producer?.eventKey).toBe("engine-host:codex:thread-final:6000");
    expect(appended.at(-1)).toMatchObject({ kind: "turn-ended", producer: { eventKey: "engine-host:codex:thread-final:6001" } });
    expect(appended).toHaveLength(deltas.length + 1);
  });

  test("a live delta is handed over without waiting for the next one", async () => {
    const stream = hostStream();
    const events = coalesceReadyEngineDeltas(stream.iterator);
    stream.push(delta(1, "first "));
    expect(await events.next()).toEqual({ done: false, value: delta(1, "first ") });
    const pending = events.next();
    setTimeout(() => stream.push(delta(2, "second "), delta(3, "third")), 5);
    expect(await pending).toEqual({ done: false, value: { ...delta(3, "second third"), foldedTextLengths: [7, 5] } });
    stream.end();
    expect(await events.next()).toEqual({ done: true, value: undefined });
  });

  test("only consecutive deltas of one turn fold, and every other event keeps its place", async () => {
    const stream = hostStream();
    const item: RuntimeEvent = { kind: "item", turnId: "turn-a", item: { type: "agentMessage", id: "a" }, phase: "completed", seq: 3 };
    stream.push(delta(1, "a"), delta(2, "b"), item, delta(4, "c", "turn-a"), delta(5, "d", "turn-b"), delta(6, "e", "turn-b"));
    stream.end();
    const seen: CoalescedEngineEvent[] = [];
    const events = coalesceReadyEngineDeltas(stream.iterator);
    for (let next = await events.next(); !next.done; next = await events.next()) seen.push(next.value);
    expect(seen).toEqual([
      { kind: "delta", turnId: "turn-final", text: "ab", seq: 2, foldedTextLengths: [1, 1] },
      item,
      { kind: "delta", turnId: "turn-a", text: "c", seq: 4 },
      { kind: "delta", turnId: "turn-b", text: "de", seq: 6, foldedTextLengths: [1, 1] },
    ]);
  });

  test("a gap in the host's sequence ends the fold, so every folded length has its own sequence", async () => {
    const stream = hostStream();
    stream.push(delta(1, "a"), delta(2, "bb"), delta(4, "ccc"), delta(5, "d"));
    stream.end();
    const seen: CoalescedEngineEvent[] = [];
    const events = coalesceReadyEngineDeltas(stream.iterator);
    for (let next = await events.next(); !next.done; next = await events.next()) seen.push(next.value);
    expect(seen).toEqual([
      { ...delta(2, "abb"), foldedTextLengths: [1, 2] },
      { ...delta(5, "cccd"), foldedTextLengths: [3, 1] },
    ]);
    const projected = projectEngineHostEvent("conversation_gap", "codex:thread-gap", seen[1]);
    expect(projected).toMatchObject({ payload: { text: "cccd" }, foldedTextLengths: [3, 1], producer: { eventKey: "engine-host:codex:thread-gap:5" } });
  });

  test("text JSON doubles ends a fold before the projected payload passes the journal's budget", async () => {
    // Every character here costs two serialized bytes, so the raw text bound
    // alone would admit a payload the journal refuses.
    const fragment = "\\\n\"\t";
    const stream = hostStream();
    stream.push(...Array.from({ length: 4_096 }, (_, index) => delta(index + 1, fragment)));
    stream.push({ kind: "turn-ended", turnId: "turn-final", status: "completed", seq: 4_097 });
    stream.end();
    const conversationId = `codex_${"c".repeat(24)}`;
    const appended: NonNullable<ReturnType<typeof projectEngineHostEvent>>[] = [];
    const events = coalesceReadyEngineDeltas(stream.iterator, conversationId);
    for (let next = await events.next(); !next.done; next = await events.next()) {
      const projected = projectEngineHostEvent(conversationId, "codex:thread-escaped", next.value)!;
      expect(() => assertRuntimeEvent(projected)).not.toThrow();
      appended.push(projected);
    }
    const deltas = appended.filter((event) => event.kind === "delta");
    expect(deltas.map((event) => event.payload.text).join("")).toBe(fragment.repeat(4_096));
    expect(deltas.length).toBeLessThanOrEqual(4);
    // Sequence metadata stays whole: each fold names its last sequence and the
    // length of every delta in it.
    let seq = 0;
    for (const event of deltas) {
      seq += event.foldedTextLengths!.length;
      expect(event.foldedTextLengths!.every((length) => length === fragment.length)).toBe(true);
      expect(event.producer?.eventKey).toBe(`engine-host:codex:thread-escaped:${seq}`);
    }
    expect(seq).toBe(4_096);
    expect(appended.at(-1)).toMatchObject({ kind: "turn-ended", producer: { eventKey: "engine-host:codex:thread-escaped:4097" } });
  });

  test("a failure read ahead is raised after the text folded before it", async () => {
    const failure = new Error("host stream failed");
    let index = 0;
    const source: AsyncIterator<RuntimeEvent> = {
      next: async () => {
        index += 1;
        if (index <= 2) return { done: false, value: delta(index, `part${index} `) };
        throw failure;
      },
    };
    const events = coalesceReadyEngineDeltas(source);
    expect(await events.next()).toEqual({ done: false, value: { ...delta(2, "part1 part2 "), foldedTextLengths: [6, 6] } });
    await expect(events.next()).rejects.toBe(failure);
  });
});


test("retained previews cross journal projection and conversation live-turn readers with exact tool identities and failure outcomes", () => {
  const cases = [
    { engine: "codex", item: { type: "commandExecution", id: "cmd", command: "printf output", exitCode: 7, aggregatedOutput: "x".repeat(20_000) }, id: "cmd" },
    { engine: "codex", item: { type: "fileChange", id: "patch", status: "failed", changes: [{ path: "file.ts", diff: "x".repeat(20_000) }] }, id: "patch" },
    { engine: "codex", item: { type: "mcpToolCall", id: "mcp", tool: "read", server: "fixture", error: { code: 1 }, result: { content: [{ type: "text", text: "x".repeat(20_000) }] } }, id: "mcp" },
    { engine: "copilot", item: { sessionUpdate: "tool_call_update", toolCallId: "acp", title: "Read", status: "failed", rawOutput: "x".repeat(20_000) }, id: "acp" },
  ];
  for (const { engine, item, id } of cases) {
    const window = new HostEventWindow();
    window.append({ kind: "item", turnId: "turn", seq: 1, phase: "completed", item });
    expect(window.heapAttribution().trimmedEvents).toBe(1);
    const projected = projectEngineHostEvent("conversation_preview", `${engine}:session`, window.events[0]!)!;
    expect(() => assertRuntimeEvent(projected)).not.toThrow();
    const live = projectRuntimeLiveTurnItem(null, "turn", projected.payload.item, "completed", "2026-11-12T00:00:00.000Z");
    if (engine === "copilot") {
      expect(projected.payload.item).toMatchObject({ toolCallId: id, status: "failed" });
      expect(runtimeLiveTurnItems(live)).toEqual(runtimeLiveTurnItems(projectRuntimeLiveTurnItem(null, "turn", item, "completed", "2026-11-12T00:00:00.000Z")));
    } else {
      expect(runtimeLiveTurnItems(live).find(row => row.tool)).toMatchObject({ itemId: id, tool: { status: "err" } });
    }
  }
  const window = new HostEventWindow();
  window.append({ kind: "item", turnId: "turn", seq: 1, phase: "completed", item: {
    type: "assistant", message: { content: [{ type: "tool_use", id: "write", name: "Write", input: { file_path: "file.ts", content: "x".repeat(20_000) } }] },
  } });
  window.append({ kind: "item", turnId: "turn", seq: 2, phase: "completed", item: {
    type: "user", message: { content: [{ type: "tool_result", tool_use_id: "write", is_error: true, content: "x".repeat(20_000) }] },
  } });
  let live: ReturnType<typeof projectRuntimeLiveTurnItem> = null;
  for (const event of window.events) {
    const projected = projectEngineHostEvent("conversation_preview", "claude:session", event)!;
    expect(() => assertRuntimeEvent(projected)).not.toThrow();
    live = projectRuntimeLiveTurnItem(live, "turn", projected.payload.item, "completed", "2026-11-12T00:00:00.000Z");
  }
  expect(runtimeLiveTurnItems(live).find(row => row.tool)).toMatchObject({ itemId: "write", tool: { status: "err" } });
});


test("private relay media never enters small journal items for either engine", () => {
  const ref = `media_${"a".repeat(32)}`, pixels = "aW1hZ2U=";
  const items = [
    { type: "mcpToolCall", id: "media-call", tool: "relay_service_tools", arguments: { seed_media_refs: [ref] },
      result: { content: [{ type: "image", mimeType: "image/png", data: pixels }], output: ref }, status: "completed" },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "media-call", content: [
      { type: "text", text: JSON.stringify({ media: [{ ref }] }) }, { type: "image", source: { type: "base64", data: pixels, media_type: "image/png" } },
    ] }] } },
  ];
  for (const engine of ["codex", "claude"] as const) for (const item of items) {
    const projected = projectEngineHostEvent("conversation_media", `${engine}:media`, { kind: "item", phase: "completed", turnId: "turn-media", seq: 1, item });
    expect(JSON.stringify(projected)).not.toContain(ref); expect(JSON.stringify(projected)).not.toContain(pixels);
    expect(JSON.stringify(item)).toContain(pixels);
  }
});

test("private relay media is removed before Claude and Codex events reach the file ledger", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "relay-media-ledger-"));
  try {
    const store = new FileRuntimeEventStore(directory);
    const ref = `media_${"b".repeat(32)}`;
    const pixels = "cHJpdmF0ZS1waXhlbHM=";
    for (const engine of ["claude", "codex"] as const) {
      const project = createEngineHostLedgerProjection();
      const host = `${engine}:private-media`;
      const events: RuntimeEvent[] = [
        { kind: "item", turnId: "turn", phase: "completed", seq: 1,
          item: { type: "mcpToolCall", tool: "relay_service_tools", result: { content: [{ type: "image", mimeType: "image/png", data: pixels }], ref } },
          voiceResponse: { responseId: "voice", text: `${JSON.stringify({ type: "image", mimeType: "image/png", data: pixels })} caption ${ref}` } },
      { kind: "voice-chunk", turnId: "turn", seq: 2, delivery: streamingVoiceDelivery({ sourceTurnId: "turn", chunkIndex: 0, startOffset: 0, endOffset: ref.length,
        text: `${JSON.stringify({ type: "image", mimeType: "image/png", data: pixels })} ${ref}` }) },
        { kind: "delta", turnId: "turn", seq: 3, text: `split ${ref.slice(0, 6)}` },
        { kind: "delta", turnId: "turn", seq: 4, text: ref.slice(6) },
      { kind: "delta", turnId: "turn", seq: 5, text: `image ${JSON.stringify({ type: "image", mimeType: "image/png", data: pixels })}` },
      ];
      for (const event of events) store.append(host, project(event));
      const stored = JSON.stringify(store.load(host));
      expect(stored).not.toContain(ref);
      expect(stored).not.toContain(pixels);
      expect(stored).not.toContain("\"data\":");
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("formatted and nested JSON text wrappers do not retain image bytes or media refs", () => {
  const ref = `media_${"d".repeat(32)}`;
  const pixels = "cHJpdmF0ZS1waXhlbHM=";
  const inner = JSON.stringify({ image: { mimeType: "image/png", data: pixels, ref } });
  const wrapped = `\n\u001b[1mResult:\u001b[0m\n\`\`\`json\n${JSON.stringify({ content: inner, tool: "relay_service_tools" })}\n\`\`\``;
  const projected = redactMediaProjection(wrapped);
  expect(projected).not.toContain(ref);
  expect(projected).not.toContain(pixels);
});

test("JSON wrapper prefixes and suffixes redact media refs while preserving ordinary text", () => {
  const ref = `media_${"1".repeat(32)}`;
  const wrapped = `before ${ref} relay_service_tools ${JSON.stringify({ ok: true })} after ${ref}`;
  const safe = redactMediaProjection(wrapped);
  expect(safe).not.toContain(ref);
  expect(safe).toContain("before [private media]");
  expect(safe).toContain("after [private media]");
  expect(safe).toContain('"ok":true');
});

test("relay MCP failures remain failed after private error data is removed", () => {
  const ref = `media_${"2".repeat(32)}`;
  const projected = projectEngineHostEvent("conversation_private", "codex:thread-private", {
    kind: "item", turnId: "turn-private", seq: 1, phase: "completed",
    item: { type: "mcpToolCall", id: "call-private", server: "viewer", tool: "relay_service_tools",
      status: "completed", error: { message: `request failed ${ref}` } },
  });
  const item = projected!.payload.item as Record<string, unknown>;
  expect(item).toMatchObject({ type: "mcpToolCall", id: "call-private", status: "failed" });
  expect(item).not.toHaveProperty("error");
  expect(JSON.stringify(item)).not.toContain(ref);
  expect(runtimeLiveTurnItems(projectRuntimeLiveTurnItem(null, "turn-private", item, "completed", "2026-11-15T00:00:00.000Z"))[0]?.tool)
    .toMatchObject({ status: "err" });
});

test("code-mode image wrappers with multiple JSON values are discarded", () => {
  const pixels = "cHJpdmF0ZS1waXhlbHM=";
  const wrapped = `Result: ${JSON.stringify({ content: [{ type: "image", data: pixels }] })}\n${JSON.stringify({ text: "next block" })}`;
  expect(redactMediaProjection(wrapped)).not.toContain(pixels);
});

test("live journal projection redacts voice fields and refs split across arrivals", () => {
  const ref = `media_${"e".repeat(32)}`;
  const directJournalVoice = projectEngineHostEvent("conversation_private", "claude:thread", {
    kind: "item", turnId: "turn", seq: 5, phase: "completed", item: { type: "assistant", text: "safe" },
    voiceResponse: { responseId: "voice", text: `spoken ${ref}` },
  });
  expect(JSON.stringify(directJournalVoice)).not.toContain(ref);
  const project = createEngineHostLedgerProjection();
  const first = project({ kind: "delta", turnId: "turn", seq: 1, text: `caption ${ref.slice(0, 19)}` });
  const second = project({ kind: "delta", turnId: "turn", seq: 2, text: ref.slice(19) });
  const voice = project({ kind: "item", turnId: "turn", seq: 3, phase: "completed",
    item: { type: "agentMessage", text: "safe" }, voiceResponse: { responseId: "voice", text: `spoken ${ref}` } });
  const chunk = project({ kind: "voice-chunk", turnId: "turn", seq: 4,
    delivery: streamingVoiceDelivery({ sourceTurnId: "turn", chunkIndex: 0, startOffset: 0, endOffset: ref.length, text: ref }) });
  expect(JSON.stringify([first, second, voice, chunk])).not.toContain(ref);
  expect((voice as Extract<RuntimeEvent, { kind: "item" }>).voiceResponse?.text).toContain("[private media]");
  expect((chunk as Extract<RuntimeEvent, { kind: "voice-chunk" }>).delivery.responses[0]?.text).toContain("[private media]");
});

test("durable stream projections keep every split of a media ref private", () => {
  const ref = `media_${"f".repeat(32)}`;
  for (let split = 1; split < ref.length; split++) {
    for (const engine of ["claude", "codex"] as const) {
      const project = createEngineHostLedgerProjection();
      const first = project({ kind: "delta", turnId: "turn", seq: 1, text: `before ${ref.slice(0, split)}` });
      const second = project({ kind: "delta", turnId: "turn", seq: 2, text: ref.slice(split) });
      const journal = [first, second].map(event => projectEngineHostEvent("conversation_private", `${engine}:thread`, event as CoalescedEngineEvent));
      expect(journal.map(event => event?.payload.text ?? "").join("")).not.toContain(ref);
    }
  }
});

test("ordinary text suffixes survive mismatch and turn end", () => {
  const project = createEngineHostLedgerProjection();
  const pieces = [
    (project({ kind: "delta", turnId: "turn", seq: 1, text: "I am" }) as Extract<RuntimeEvent, { kind: "delta" }>).text,
    (project({ kind: "delta", turnId: "turn", seq: 2, text: " working." }) as Extract<RuntimeEvent, { kind: "delta" }>).text,
    (project({ kind: "delta", turnId: "turn", seq: 3, text: " Done." }) as Extract<RuntimeEvent, { kind: "delta" }>).text,
  ];
  const end = project({ kind: "turn-ended", turnId: "turn", seq: 4, status: "completed" });
  const tail = project.flushPendingText();
  expect(pieces.join("") + tail).toBe("I am working. Done.");
  expect(end.kind).toBe("turn-ended");
});

test("independent delta and voice streams keep exact text across consecutive turns", () => {
  const project = createEngineHostLedgerProjection();
  const delta = project({ kind: "delta", turnId: "first", seq: 1, text: "I am" }) as Extract<RuntimeEvent, { kind: "delta" }>;
  const voice = project({ kind: "item", turnId: "first", seq: 2, phase: "completed",
    item: { type: "agentMessage", text: "safe" }, voiceResponse: { responseId: "voice-one", text: "spoken text" } }) as Extract<RuntimeEvent, { kind: "item" }>;
  const end = project({ kind: "turn-ended", turnId: "first", seq: 3, status: "completed" });
  const second = project({ kind: "delta", turnId: "second", seq: 4, text: "Hello." }) as Extract<RuntimeEvent, { kind: "delta" }>;
  expect(delta.text + project.flushPendingText("first", "delta")).toBe("I am");
  expect(voice.voiceResponse?.text).toBe("spoken text");
  expect(second.text).toBe("Hello.");
  expect(end.kind).toBe("turn-ended");
  expect(project.flushPendingText("first")).toBe("");
});

test("held ref prefixes are isolated by stream and replaced on mismatch or turn end", () => {
  const project = createEngineHostLedgerProjection();
  const ref = `media_${"3".repeat(32)}`;
  const partial = project({ kind: "delta", turnId: "turn-one", seq: 1, text: `caption ${ref.slice(0, 12)}` }) as Extract<RuntimeEvent, { kind: "delta" }>;
  const voice = project({ kind: "item", turnId: "turn-one", seq: 2, phase: "completed",
    item: { type: "agentMessage", text: "safe" }, voiceResponse: { responseId: "voice-two", text: "voice stays exact" } }) as Extract<RuntimeEvent, { kind: "item" }>;
  expect(partial.text).toBe("caption ");
  expect(voice.voiceResponse?.text).toBe("voice stays exact");
  expect(project.flushPendingText("turn-one", "delta")).toBe("[private media]");
  const held = project({ kind: "delta", turnId: "turn-two", seq: 3, text: `again ${ref.slice(0, 12)}` }) as Extract<RuntimeEvent, { kind: "delta" }>;
  const mismatch = project({ kind: "delta", turnId: "turn-two", seq: 4, text: " ordinary" }) as Extract<RuntimeEvent, { kind: "delta" }>;
  expect(held.text).toBe("again ");
  expect(mismatch.text).toBe("[private media] ordinary");
  expect(project.flushPendingText("turn-two")).toBe("");
});


test.each([false, true])("coalesced privacy projections retain valid lengths and exact journal delivery credit (media: %s)", async media => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-fold-credit-"));
  const filename = path.join(root, "journal.sqlite");
  let journal = new RuntimeJournal(filename, { structuredHosts: true });
  const ref = `media_${"a".repeat(32)}`;
  const text = media ? ["caption m", ref.slice(1), " end."] : ["caption d", "ata", " flow."];
  const events: RuntimeEvent[] = text.map((text, index) => ({ kind: "delta", turnId: "turn-fold", seq: index + 1, text }));
  const key = "claude:fold-credit";
  try {
    // A predecessor has already recorded the first part. Its held namespace
    // prefix belongs to the later part when the replacement projects the fold.
    journal.append(projectEngineHostEvent("conversation_fold", key, createEngineHostLedgerProjection()(events[0]))!);
    const iterator = coalesceReadyEngineDeltas((async function* () { yield* events; })()[Symbol.asyncIterator]());
    const folded = (await iterator.next()).value!;
    expect("foldedTextLengths" in folded).toBe(true);
    const project = createEngineHostLedgerProjection();
    const safe = project(folded) as CoalescedEngineEvent;
    const row = projectEngineHostEvent("conversation_fold", key, safe)!;
    expect(() => assertRuntimeEvent(row)).not.toThrow();
    journal.append(row);
    journal.append(projectEngineHostEvent("conversation_fold", key, { kind: "turn-ended", turnId: "turn-fold", status: "completed", seq: 4 })!);
    journal.close(); journal = new RuntimeJournal(filename, { structuredHosts: true });
    const stored = journal.replay(0).events;
    expect(stored.filter(row => row.kind === "delta").map(row => row.payload.text).join("")).toBe(media ? "caption [private media] end." : "caption data flow.");
    expect(stored.at(-1)).toMatchObject({ kind: "turn-ended", payload: { outcome: "completed" } });
    await iterator.return?.();
  } finally { journal.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
