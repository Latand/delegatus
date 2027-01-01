import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { carriesRoleMemory, codexMemoryEvidence, legacyRoleMemoryBlock } from "./codexRoleMemory";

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

test("a large prior tool result does not hide the latest developer block", async () => {
  append({ type: "function_call_output", output: "x".repeat(3 * 1024 * 1024) + block });
  expect(await codexMemoryEvidence(file, block, true)).toBe("refresh");
  append(message(block));
  expect(await codexMemoryEvidence(file, block, true)).toBe("current");
});

test("an adjacent order cannot become part of a compact role refresh or quote proof of delivery", async () => {
  const section = "Learned rules (Delegatus role memory): 1 role\n- [r_000000000000000a] Check each record.";
  expect(legacyRoleMemoryBlock("Seat orders.\n\n" + section + "\n\nLaunch guidance.")).toBe(section);
  append(message("An example mentions " + section));
  expect(await codexMemoryEvidence(file, section, true)).toBe("refresh");
});

test("a developer block survives several pages and a split UTF-8 character until compaction replaces it", async () => {
  append(message(block));
  for (let n = 0; n < 7; n++) append({ output: "語".repeat(155_000) }, "event_msg");
  expect(await codexMemoryEvidence(file, block, true)).toBe("current");
  append({ replacement_history: [message(block, "user")] }, "compacted");
  expect(await codexMemoryEvidence(file, block, true)).toBe("refresh");
});

test("raw role input must be an exact developer section", async () => {
  const role = "Check the fixture.\nInspect the result.";
  append(message(role, "user"));
  append(message(role + " Extra."));
  append(message("Other content.\n" + role));
  expect(await codexMemoryEvidence(file, role, true)).toBe("refresh");
  append(message(role + "\n\nOther guidance."));
  expect(await codexMemoryEvidence(file, role, true)).toBe("current");
});
