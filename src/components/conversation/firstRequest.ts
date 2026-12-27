import { createFeedSession, type Item } from "@/components/feed/parse";
import type { FileEntry, LogChunk } from "@/lib/types";

/*
 * The request a conversation started with, read from the start of its
 * transcript. The feed holds the end of a long history and pages backwards, so
 * walking to the first message costs one read per page; this reads forward from
 * byte zero through the same history endpoint and stops at the first message
 * somebody sent. How long the conversation has grown changes nothing.
 */

/** The first read: one tail window, which the server never reads less than. */
const HEAD_BYTES = 768 * 1024;
/** Later reads take the most the server gives: a first message can carry pictures. */
const PAGE_BYTES = 4 * 1024 * 1024;
/** Eight pages past the head. A transcript with no message by then has none to show. */
const MAX_READS = 9;

/** The words of a row somebody sent to the agent, or null for any other row. */
function requestText(item: Item): string | null {
  switch (item.kind) {
    case "user": return item.text;
    case "voice": return item.input || item.delta;
    /* An agent's or a teammate's message: a conversation another agent opened starts with one. */
    case "tmsg": return item.text || item.summary;
    /* A delivered Claude record names its sender in the ledger; its words are the request either way. */
    case "sysmsg": return item.deliveredMessage ? item.text : null;
    default: return null;
  }
}

/** The exact text of the conversation's first message, or null when it holds none. Rejects when a read fails. */
export async function readFirstRequest(file: Pick<FileEntry, "path" | "engine" | "fmt">, signal?: AbortSignal): Promise<string | null> {
  /* One session over a window that only grows: each page parses its own lines. */
  const session = createFeedSession({ engine: file.engine, fmt: file.fmt, showSvc: false, lineFilter: "" });
  const lines: string[] = [];
  let partial = "";
  let at = 0;
  for (let read = 0; read < MAX_READS; read += 1) {
    const bytes = read === 0 ? HEAD_BYTES : PAGE_BYTES;
    const response = await fetch(`/api/log?path=${encodeURIComponent(file.path)}&before=${at + bytes}&bytes=${bytes}`, { signal, cache: "no-store" });
    const chunk = await response.json() as LogChunk | { error?: string };
    if (!response.ok || !("data" in chunk)) throw new Error("the start of the conversation could not be read");
    /* The server ends a page at the file's end, so the last one can begin before what is already here. */
    const page = new TextEncoder().encode(chunk.data).subarray(Math.max(0, at - chunk.start));
    at += page.length;
    const ended = page.length === 0 || at >= chunk.size;
    const parts = (partial + new TextDecoder().decode(page)).split("\n");
    /* A record cut by the page's edge waits for the next page. */
    partial = ended ? "" : parts.pop() ?? "";
    lines.push(...parts.map((line) => line.trim()).filter(Boolean));
    for (const { item } of session.feed(lines, 0).items) {
      const words = requestText(item);
      if (words?.trim()) return words;
    }
    if (ended) return null;
  }
  return null;
}
