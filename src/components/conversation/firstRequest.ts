import { createFeedSession, isProvisionalUser, sentCardText, type Item } from "@/components/feed/parse";
import type { FileEntry, LogChunk, TranscriptLineage } from "@/lib/types";

/*
 * The request a conversation started with, read from the start of its
 * transcripts. The feed holds the end of a long history and pages backwards, so
 * walking to the first message costs one read per page; this reads forward from
 * byte zero through the same history endpoint and stops at the first message
 * somebody sent. How long the conversation has grown changes nothing. After an
 * account switch the start can lie in an older file, so the server first names
 * the conversation's files, oldest first.
 */

/** The first read: one tail window, which the server never reads less than. */
const HEAD_BYTES = 768 * 1024;
/** Later reads take the most the server gives: a first message can carry pictures. */
const PAGE_BYTES = 4 * 1024 * 1024;
/** Eight pages past the head. */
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
    default: return sentCardText(item);
  }
}

async function readLog<T>(query: string, key: keyof T & string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/log?${query}`, { signal, cache: "no-store" });
  const answer = await response.json() as T | { error?: string };
  if (!response.ok || !(key in (answer as object))) throw new Error("the start of the conversation could not be read");
  return answer as T;
}

/** The exact text of the conversation's first message, or null when it holds none. Rejects when its start cannot be read. */
export async function readFirstRequest(file: Pick<FileEntry, "path" | "engine" | "fmt">, signal?: AbortSignal): Promise<string | null> {
  const lineage = await readLog<TranscriptLineage>(`path=${encodeURIComponent(file.path)}&lineage=1`, "paths", signal);
  /* What a later file opens with would pass for the request. */
  if (!lineage.complete) throw new Error("the conversation's oldest transcript is gone");
  for (const path of lineage.paths) {
    const words = await firstMessageOf({ ...file, path }, signal);
    if (words !== null) return words;
  }
  return null;
}

async function firstMessageOf(file: Pick<FileEntry, "path" | "engine" | "fmt">, signal?: AbortSignal): Promise<string | null> {
  /* One session over a window that only grows: each page parses its own lines. */
  const session = createFeedSession({ engine: file.engine, fmt: file.fmt, showSvc: false, lineFilter: "" });
  const lines: string[] = [];
  let partial = "";
  let at = 0;
  for (let read = 0; read < MAX_READS; read += 1) {
    const bytes = read === 0 ? HEAD_BYTES : PAGE_BYTES;
    const chunk = await readLog<LogChunk>(`path=${encodeURIComponent(file.path)}&before=${at + bytes}&bytes=${bytes}`, "data", signal);
    /* The server ends a page at the file's end, so the last one can begin before what is already here. */
    const page = new TextEncoder().encode(chunk.data).subarray(Math.max(0, at - chunk.start));
    at += page.length;
    const ended = page.length === 0 || at >= chunk.size;
    const parts = (partial + new TextDecoder().decode(page)).split("\n");
    /* A record cut by the page's edge waits for the next page. */
    partial = ended ? "" : parts.pop() ?? "";
    lines.push(...parts.map((line) => line.trim()).filter(Boolean));
    const { items } = session.feed(lines, 0);
    for (const { item, src } of items) {
      if (isProvisionalUser(item)) {
        /* Nothing vouched for it by the end: the harness wrote it. */
        if (ended) continue;
        break;
      }
      if (!requestText(item)?.trim()) continue;
      /* One message can fill several rows, all of one record; the next record is another send. */
      return items.filter((entry) => entry.src === src).map((entry) => requestText(entry.item)).filter((words) => words?.trim()).join("\n");
    }
    if (ended) return null;
  }
  throw new Error("no message this near the start of the conversation");
}
