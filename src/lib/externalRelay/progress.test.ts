import { expect, test } from "bun:test";
import { mapAgentLine, progressForEvent, withoutProgressNote } from "./progress";
test("maps only commentary and redacts credentials", () => {
  expect(
    mapAgentLine(
      "codex",
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "Checking notes\nNext" },
      }),
    ),
  ).toEqual([{ type: "note", text: "Checking notes\nNext" }]);
  expect(
    mapAgentLine(
      "codex",
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: '{"action":"reply"}' },
      }),
    ),
  ).toEqual([]);
  expect(
    mapAgentLine(
      "codex",
      JSON.stringify({
        type: "item.started",
        item: { type: "command_execution" },
      }),
    )[0]?.type,
  ).toBe("violation");
  expect(
    mapAgentLine(
      "claude",
      JSON.stringify({
        type: "system",
        subtype: "init",
        tools: ["StructuredOutput", "Bash"],
        mcp_servers: [],
      }),
    )[0]?.type,
  ).toBe("violation");
  expect(
    mapAgentLine(
      "claude",
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "Checking" },
            { type: "tool_use", name: "StructuredOutput" },
          ],
        },
      }),
    ),
  ).toEqual([{ type: "note", text: "Checking" }]);
  const progress = progressForEvent({
    type: "note",
    text: "Bearer abc123\n next",
  });
  expect(progress?.kind).toBe("note");
  expect(progress?.label).not.toContain("abc123");
  expect(progress?.label).not.toContain("\n");
});
test("note progress uses the first non-empty line and preserves code points", () => {
  expect(
    progressForEvent({ type: "note", text: "  \n  First line  \nSecond line" })?.label,
  ).toBe("First line");
  const label = progressForEvent({
    type: "note",
    text: "😀".repeat(161) + "\nLater",
  })?.label;
  expect(label).toBe("😀".repeat(160));
});
test("the web search events pass only when the profile has web search, and nothing else new does", () => {
  const search = { webSearch: true };
  const codexStarted = JSON.stringify({ type: "item.started", item: { id: "s1", type: "web_search", query: "", action: { type: "other" } } });
  const codexDone = JSON.stringify({ type: "item.completed", item: { id: "s1", type: "web_search", query: "bun version", action: { type: "search", query: "bun version" } } });
  expect(mapAgentLine("codex", codexStarted)[0]?.type).toBe("violation");
  expect(mapAgentLine("codex", codexStarted, search)).toEqual([{ type: "provider_open", open: { urls: [], id: "s1", pending: true } }, { type: "tool", phase: "start", tool: "web_search", ok: null }]);
  expect(mapAgentLine("codex", codexDone, search)).toEqual([{ type: "provider_open", open: { urls: [], id: "s1", search: true } }, { type: "tool", phase: "done", tool: "web_search", ok: null }]);
  for (const type of ["command_execution", "mcp_tool_call", "file_change", "collab_tool_call"])
    expect(mapAgentLine("codex", JSON.stringify({ type: "item.started", item: { type } }), search)[0]?.type).toBe("violation");
  const init = (tools: string[]) => JSON.stringify({ type: "system", subtype: "init", tools, mcp_servers: [] });
  expect(mapAgentLine("claude", init(["StructuredOutput", "WebSearch"]))[0]?.type).toBe("violation");
  expect(mapAgentLine("claude", init(["WebSearch", "StructuredOutput"]), search)).toEqual([]);
  expect(mapAgentLine("claude", init(["StructuredOutput"]), search)[0]?.type).toBe("violation");
  expect(mapAgentLine("claude", init(["StructuredOutput", "WebSearch", "WebFetch"]), search)[0]?.type).toBe("violation");
  const use = (name: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input: { query: "q" } }] } });
  expect(mapAgentLine("claude", use("WebSearch"))[0]?.type).toBe("violation");
  expect(mapAgentLine("claude", use("WebSearch"), search)).toEqual([{ type: "tool", phase: "start", tool: "web_search", ok: null }]);
  expect(mapAgentLine("claude", use("WebFetch"), search)[0]?.type).toBe("violation");
  expect(mapAgentLine("claude", use("Bash"), search)[0]?.type).toBe("violation");
  // A search reaches the service as a tool progress line.
  expect(progressForEvent({ type: "tool", phase: "start", tool: "web_search", ok: null })).toMatchObject({ kind: "tool_start", tool: "web_search", status: "running" });
});

test("image items are admitted only in the negotiated image profile", () => {
  for (const type of ["image_generation", "image_generation_call"]) {
    const line = JSON.stringify({ type: "item.completed", item: { type } });
    expect(mapAgentLine("codex", line, { webSearch: false, imageGeneration: true })).toEqual([{ type: "tool", phase: "done", tool: "image_generation", ok: null }]);
    expect(mapAgentLine("codex", line)[0]?.type).toBe("violation");
  }
});

for (const type of ["open_page", "openPage", "find_in_page", "findInPage", "other", "futureAction"]) test(`collects provider open ${type} with every result URL`, () => {
  const events = mapAgentLine("codex", JSON.stringify({ type: "item.completed", item: { type: "web_search", action: { type, url: "https://example.org/start", results: [{ url: "https://example.org/redirected" }] }, results: [{ url: "https://example.org/final" }] } }), { webSearch: true });
  expect(events[0]).toEqual({ type: "provider_open", open: { urls: ["https://example.org/start", "https://example.org/redirected", "https://example.org/final"] } });
  expect(progressForEvent(events[0]!)).toBeNull();
});

test("a Claude progress line repeated at the head of the structured answer is removed", () => {
  const note = "Готую коротку репліку.";
  const events = mapAgentLine("claude", JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: note },
    { type: "tool_use", name: "StructuredOutput", input: {} }] } }));
  expect(events).toEqual([{ type: "note", text: note }]);
  const reply = "Зустріч перенесли на пʼятницю.";
  const answer = { action: "reply", text: `${note}\n\n${reply}`, reply_to: "m1", format: "plain", buttons: [] };
  expect(withoutProgressNote(answer, (events[0] as { text: string }).text)).toEqual({ ...answer, text: reply });
});

test("an answer made only of the progress line keeps no text", () => {
  const note = "Checking the docs.\nThen writing the reply.";
  expect(withoutProgressNote({ action: "reply", text: "  Checking   the docs.\r\n\nThen writing the reply.\n", reply_to: null }, note))
    .toEqual({ action: "reply", text: "", reply_to: null });
});

test("removing the progress line moves mention offsets and drops mentions inside it", () => {
  const note = "Writing to Ann.";
  const answer = { action: "reply", text: "Writing to Ann.\nAnn, it is done 😀", reply_to: null, format: "plain",
    mentions: [{ author_key: "u1", offset: 11, length: 3 }, { author_key: "u1", offset: 16, length: 3 }] };
  expect(withoutProgressNote(answer, note)).toEqual({ ...answer, text: "Ann, it is done 😀",
    mentions: [{ author_key: "u1", offset: 0, length: 3 }] });
});

test("answers that do not open with the progress line pass unchanged", () => {
  const note = "Writing a short reply.";
  const later = { action: "reply", text: "Hi there\nWriting a short reply.", reply_to: null };
  const partial = { action: "reply", text: "Writing a short reply. Hi there", reply_to: null };
  const blank = { action: "reply", text: "\n\nHi there", reply_to: null };
  for (const answer of [later, partial, blank]) expect(withoutProgressNote(answer, note)).toBe(answer);
  const handoff = { action: "handoff", text: "", reply_to: null };
  expect(withoutProgressNote(handoff, note)).toBe(handoff);
  expect(withoutProgressNote(null, note)).toBeNull();
  const empty = { action: "reply", text: "Writing a short reply.\nHi", reply_to: null };
  expect(withoutProgressNote(empty, " \n ")).toBe(empty);
});
