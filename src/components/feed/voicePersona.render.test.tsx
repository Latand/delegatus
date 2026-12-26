import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { FileEntry } from "@/lib/types";

import { TimelineItem } from "@/components/feed/timeline/Timeline";
import { buildFeed } from "./parse";

const codexFile = {
  path: "/sessions/conversation_voice.jsonl",
  engine: "codex",
  fmt: "codex",
  activity: "recent",
} as FileEntry;

test("the canonical voice persona developer item is first and renders as one closed system line", () => {
  const persona = "Your name is Alik. Speak the operator's language.";
  const lines = [
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-08-02T10:00:00.000Z",
      payload: {
        type: "message",
        id: `msg_voice_persona_${"a".repeat(46)}`,
        role: "developer",
        content: [{ type: "input_text", text: persona }],
      },
    }),
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-08-02T10:00:01.000Z",
      payload: {
        type: "message",
        id: "spoken-turn",
        role: "user",
        content: [{ type: "input_text", text: "Give me the status." }],
      },
    }),
  ];

  const feed = buildFeed(codexFile, lines, false, "");
  expect(feed.items.map((item) => item.kind)).toEqual(["sysmsg", "user"]);
  expect(feed.items[0]).toEqual({ kind: "sysmsg", label: "developer", text: persona });

  const first = feed.items[0];
  if (!first) throw new Error("voice persona feed item missing");
  const html = renderToStaticMarkup(<TimelineItem item={first} />);
  /* One closed line that names it; never the operator's own words. */
  expect(html).toContain('data-notice="system"');
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain("developer");
  expect(html).not.toContain("data-user-bubble");
});
