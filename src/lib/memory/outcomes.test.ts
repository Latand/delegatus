import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry, setAgentRegistryForTests } from "@/lib/agent/registry";
import { encodeCodexStructuredUserText, structuredUserReference } from "@/lib/runtime/codexStructuredUserText";
import { consumeMemoryJournals, indexTranscriptSources } from "@/lib/search/transcriptSearch";
import { collectOutcomes, journalTurns } from "./collectOutcomes";
import { MemoryIndex } from "./index";

const previous = process.env.LLV_STATE_DIR;
const contents = "v1\n## General Tips\n- Granite spindle calibration.\n  Verify spacing.\n- Copper gasket inspection.\n";
let index: MemoryIndex, root: string, file: string;
const source = () => ({ path: file, engine: "codex" as const, sourceKind: "codex_summary" as const });
const entry = async (query: string) => ({ ...(await index.search({ query })).items[0], score: .99 });
const cite = (range: string) => `<oai-mem-citation>\nnotes.md:${range}|note=[fixture]\n</oai-mem-citation>`;
const turn = (request: string, ...replies: string[]) => ({ request, conversation: "thread", engine: "codex" as const, replies });
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "outcomes-"));
  process.env.LLV_STATE_DIR = path.join(root, "state");
  file = path.join(root, "notes.md");
  fs.writeFileSync(file, contents);
  index = new MemoryIndex();
  await index.refresh([source()]);
});
afterEach(() => {
  index.close();
  setAgentRegistryForTests(null);
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

test("one weight per delivered turn, separate native count, no credit across turns or entries", async () => {
  const a = await entry("granite"), b = await entry("gasket");
  for (const id of ["one", "two", "three", "four"]) index.recordInjection([a], id, "thread");
  index.recordTurn(turn("one", "Granite spindle", cite("4-4"), cite("3")));
  index.recordTurn(turn("two", "Spindle calibration"));
  index.recordTurn(turn("three", "Granite granite", cite("5"), cite("4-3")));
  index.recordTurn(turn("four", "The granite spindle note is outdated."));
  index.recordTurn(turn("elsewhere", cite("3")));
  index.recordTurn({ ...turn("three", "Granite spindle"), conversation: "other" });
  expect(index.usefulness(a.id)).toEqual({ offers: 4, weightedUses: 1.5, nativeOnly: 1, contradictions: 1, score: null });
  expect(index.usefulness(b.id)).toEqual({ offers: 0, weightedUses: 0, nativeOnly: 1, contradictions: 0, score: null });
  index.recordInjection([a], "five", "thread");
  const read = { ...turn("five"), reads: [{ path: file, first: 3, last: 3 }] };
  index.recordTurn(read);
  index.close();
  index = new MemoryIndex();
  index.recordTurn(read);
  index.recordTurn(turn("one", cite("3")));
  index.recordTurn(turn("elsewhere", cite("3")));
  expect(index.usefulness(a.id)).toEqual({ offers: 5, weightedUses: 2.5, nativeOnly: 1, contradictions: 1, score: .5 });
});

test("eight unused offers retain the source and searchable entry, ambiguous paths earn nothing", async () => {
  const a = await entry("granite");
  const other = path.join(root, "other");
  fs.mkdirSync(other);
  const duplicate = { ...source(), path: path.join(other, "notes.md") };
  fs.writeFileSync(duplicate.path, contents);
  for (let i = 0; i < 8; i++) index.recordInjection([a], "unused-" + i, "thread");
  await index.refresh([source(), duplicate], { complete: true });
  index.recordTurn(turn("unused-0", cite("3"), "Granite and generic text"));
  expect(index.usefulness(a.id)).toMatchObject({ offers: 8, weightedUses: 0, nativeOnly: 0, score: 0 });
  expect((await index.search({ query: "granite" })).items.map(e => e.id)).toContain(a.id);
  expect(fs.readFileSync(file, "utf8")).toBe(contents);
});

test("only successful Claude reads overlapping the offered lines count, and tool output is never prose", async () => {
  const a = await entry("granite"), b = await entry("gasket");
  index.recordInjection([a, b], "ask", "thread");
  const read = (id: string, offset: number, error: boolean) => [
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", id, input: { file_path: file, offset, limit: 1 } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: error, content: "Copper gasket is wrong." }] } },
  ];
  const rows = [{ type: "user", uuid: "row", message: { content: "Check" } }, ...read("miss", 5, true), ...read("hit", 4, false)];
  const bytes = Buffer.from(rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  for (const t of journalTurns(bytes, "claude", "thread", new Map([["row", "ask"]]), new Map())) index.recordTurn(t);
  expect(index.usefulness(a.id).weightedUses).toBe(1);
  expect(index.usefulness(b.id)).toMatchObject({ weightedUses: 0, contradictions: 0 });
});

test("the changed transcript feeds the final reply and a paired shell read without another prompt", async () => {
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  setAgentRegistryForTests(registry);
  const receipt = registry.beginSpawn("codex", root, { cwd: root, title: "Test" });
  const sessionId = "fixture", transcript = path.join(root, sessionId + ".jsonl");
  const key = structuredUserReference("a".repeat(64), true);
  const user = (ref: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text: encodeCodexStructuredUserText("Repeat", ref) }] });
  const reply = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
  const rows = [user(key), { type: "function_call", call_id: "read", name: "exec_command", arguments: JSON.stringify({ cmd: `sed -n '3,4p' "${file}"` }) },
    { type: "function_call_output", call_id: "read", output: "Process exited with code 0\nOutput:\nGranite" },
    user(structuredUserReference("b".repeat(64), true)), reply("Copper gasket inspection"), reply(cite("5"))];
  fs.writeFileSync(transcript, rows.map(payload => JSON.stringify({ type: "response_item", payload })).join("\n") + "\n");
  registry.settleSpawn(receipt.launchId, { key: { engine: "codex", sessionId }, artifactPath: transcript, cwd: root,
    accountId: null, status: "live", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null });
  const a = await entry("granite"), b = await entry("gasket");
  index.recordInjection([a, b], key, receipt.conversationId);
  for (const extra of ["", "\n"]) {
    fs.appendFileSync(transcript, extra);
    const stat = fs.statSync(transcript);
    const result = await indexTranscriptSources([{ path: transcript, engine: "codex", project: "fixture", size: stat.size, mtimeMs: stat.mtimeMs }]);
    expect(result.failures).toEqual([]);
    collectOutcomes(index);
    expect(index.usefulness(a.id).weightedUses).toBe(1);
    expect(index.usefulness(b.id)).toMatchObject({ weightedUses: 0, nativeOnly: 1 });
  }
});

test("replaying a citation and a read after source reordering cannot credit the new occupant", async () => {
  const a = await entry("granite"), b = await entry("gasket");
  index.recordInjection([a, b], "order", "thread");
  const event = { ...turn("order", cite("3")), reads: [{ path: file, first: 3, last: 3 }] };
  index.recordTurn(event);
  index.close();
  fs.writeFileSync(file, "v1\n## General Tips\n- Copper gasket inspection.\n- Granite spindle calibration.\n  Verify spacing.\n\n");
  index = new MemoryIndex();
  await index.refresh([source()]);
  expect((await entry("gasket")).id).toBe(b.id);
  index.recordTurn(event);
  expect(index.usefulness(a.id).weightedUses).toBe(1);
  expect(index.usefulness(b.id).weightedUses).toBe(0);
});

test("one search receipt cannot be claimed by an unrelated entry or replayed in another turn", async () => {
  const a = await entry("granite"), b = await entry("gasket");
  for (const id of ["one", "two"]) index.recordInjection([a, b], id, "thread");
  await index.open(a.id, "lookup", "thread");
  const searches = [{ id: b.id, request: "lookup" }, { id: a.id, request: "lookup" }];
  index.recordTurn({ ...turn("one"), searches });
  index.recordTurn({ ...turn("two"), searches });
  expect(index.usefulness(a.id).weightedUses).toBe(1);
  expect(index.usefulness(b.id).weightedUses).toBe(0);
});

test("failed journal work retries behind peers and coalesces appends without losing the first boundary", async () => {
  const paths = ["first", "second"].map(name => path.join(root, name + ".jsonl"));
  const append = async (files: string[]) => {
    const sources = files.map(filename => {
      fs.appendFileSync(filename, JSON.stringify({ type: "user", message: { content: "Check" } }) + "\n");
      const { size, mtimeMs } = fs.statSync(filename);
      return { path: filename, engine: "claude" as const, project: "fixture", size, mtimeMs };
    });
    expect((await indexTranscriptSources(sources)).failures).toEqual([]);
  };
  await append(paths);
  await append([paths[0]]);
  const seen: string[] = [];
  expect(() => consumeMemoryJournals((filename, _engine, _size, from) => {
    if (filename === paths[0]) throw Error("retry");
    expect(from).toBe(0);
    seen.push(filename);
  })).toThrow("memory outcome attribution deferred");
  expect(seen).toEqual([paths[1]]);
  consumeMemoryJournals((filename, _engine, size, from) => {
    expect(from).toBe(0);
    expect(size).toBe(fs.statSync(filename).size);
    seen.push(filename);
  });
  expect(seen).toEqual([paths[1], paths[0]]);
  consumeMemoryJournals(() => { throw Error("already consumed"); });
});
