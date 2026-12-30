import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { carriesRoleMemory, codexMemoryEvidence } from "./codexRoleMemory";

const block = "Learned rules (Delegatus role memory): 1 role\nCurrent memory.";
const message = (text: string, role = "developer") => ({ type: "message", role, content: [{ type: "input_text", text }] });
let root: string, file: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "role-evidence-"));
  file = join(root, "history.jsonl");
  writeFileSync(file, "");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const append = (payload: unknown, type = "response_item") => appendFileSync(file, JSON.stringify({ type, payload }) + "\n");

test("only a real role section can request a refresh", () => {
  expect(carriesRoleMemory(block)).toBe(true);
  expect(carriesRoleMemory("Seat orders.\n\n" + block)).toBe(true);
  expect(carriesRoleMemory("Mention of " + block)).toBe(false);
  expect(carriesRoleMemory(undefined)).toBe(false);
});

test("fresh, unreadable and materialized histories are distinct", async () => {
  expect(await codexMemoryEvidence(file, block, false)).toBe("empty");
  expect(await codexMemoryEvidence(root, block, true)).toBe("unavailable");
  expect(await codexMemoryEvidence(null, block, true)).toBe("unavailable");
  append({}, "turn_context");
  append(message(block, "user"));
  expect(await codexMemoryEvidence(file, block, false)).toBe("refresh");
  append(message("Other guidance.\n\n" + block + "\n\nRuntime details."));
  expect(await codexMemoryEvidence(file, block, false)).toBe("current");
});

test("a compaction supersedes earlier evidence, including blocks quoted by a tool", async () => {
  append(message(block));
  append({ replacement_history: [message(block, "user")] }, "compacted");
  append({ type: "function_call_output", output: block });
  expect(await codexMemoryEvidence(file, block, true)).toBe("refresh");
  append({ replacement_history: [message(block)] }, "compacted");
  expect(await codexMemoryEvidence(file, block, true)).toBe("current");
  append({ replacement_history: [message(block), message(block + " With one more condition.")] }, "compacted");
  expect(await codexMemoryEvidence(file, block, true)).toBe("refresh");
});

test("a replacement notice is part of the current developer block until expiry or restoration", async () => {
  const revised = block + "\n\nReplaced since these rules were first given: r_a by r_b. Follow the successor, and read it with search_memory by its id.";
  append(message("Seat orders.\n\n" + revised + "\n\nRuntime details."));
  expect(await codexMemoryEvidence(file, revised, true)).toBe("current");
  expect(await codexMemoryEvidence(file, block, true)).toBe("refresh");
  append(message(block + "\n\nRuntime details."));
  expect(await codexMemoryEvidence(file, block, true)).toBe("current");
  expect(await codexMemoryEvidence(file, revised, true)).toBe("refresh");
});

test("a large prior tool result does not hide the latest developer block", async () => {
  append({ type: "function_call_output", output: "x".repeat(3 * 1024 * 1024) + block });
  expect(await codexMemoryEvidence(file, block, true)).toBe("refresh");
  append(message(block));
  expect(await codexMemoryEvidence(file, block, true)).toBe("current");
});
