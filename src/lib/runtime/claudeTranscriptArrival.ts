import { createHash } from "node:crypto";
import fs from "node:fs";

import { nativeMergedContent, nativeTranscriptMembers } from "./claudeNativeDelivery";
import type { ClaudeDeliveryState } from "./claudeStreamBrokerHost";
import { structuredContentDigest } from "./structuredContent";
import { claudeNativeUuid, claudeTranscriptUserFromRecord, type ClaudeTranscriptUser } from "./transcriptUserRecords";

/**
 * Proof that Claude read one input, from the recipient transcript's own
 * records (docs/verification/mid-turn-delivery.md).
 *
 * The CLI takes an input that reaches it during a turn at the next tool
 * boundary. It then writes a `queued_command` attachment whose `source_uuid`
 * is the UUID the broker gave the input, and a `queue-operation` record that
 * removes it with reason `absorbed_mid_turn` and the same UUID in
 * `commandUuid`. An input the CLI keeps for its next turn gets an ordinary
 * user record under that UUID. The `enqueue` record carries no UUID and says
 * only that the input waits; a removal for any other reason says nothing about
 * reading. Neither proves anything here.
 *
 * The UUID is generated for one write, so one record proves one send. The
 * content must still be the content that was handed over.
 */
export interface ClaudeArrival {
  uuid: string;
  /** Read inside a running turn, not as the opening of a turn. */
  midTurn: boolean;
  textDigest: string;
  contentDigest: string | undefined;
  /** Null for a removal record, which repeats the text alone. */
  input: Pick<ClaudeTranscriptUser, "sessionId" | "uuid" | "prompt" | "mergedSendUuids" | "imageCount"> | null;
  sessionId: string | null;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export function claudeArrival(record: Record<string, unknown>): ClaudeArrival | null {
  if (record.type === "queue-operation") {
    return record.operation === "remove" && record.reason === "absorbed_mid_turn"
      && claudeNativeUuid(record.commandUuid) && typeof record.content === "string"
      ? { uuid: record.commandUuid, midTurn: true, textDigest: digest(record.content),
        contentDigest: structuredContentDigest({ text: record.content, images: [] }), input: null,
        sessionId: typeof record.sessionId === "string" ? record.sessionId : null } : null;
  }
  const user = claudeTranscriptUserFromRecord(record);
  if (!user?.prompt || user.nativeIdentityInvalid || !claudeNativeUuid(user.uuid)) return null;
  return { uuid: user.uuid, midTurn: record.type === "attachment", textDigest: digest(user.text), sessionId: user.sessionId ?? null,
    contentDigest: user.contentDigest,
    input: { sessionId: user.sessionId, uuid: user.uuid, prompt: true, imageCount: user.imageCount,
      ...(user.mergedSendUuids ? { mergedSendUuids: user.mergedSendUuids } : {}) } };
}

/** The sends of this session one record proves, oldest first, or null. */
export function claudeArrivalMembers(states: readonly ClaudeDeliveryState[], arrival: ClaudeArrival,
  sessionId: string): ClaudeDeliveryState[] | null {
  if (arrival.sessionId !== sessionId) return null;
  if (!arrival.input) {
    const state = states.find(row => row.native?.inputUuid === arrival.uuid);
    return state && !state.nativeUnverified && !state.nativeNoWrite && state.entry.contentDigest === arrival.contentDigest ? [state] : null;
  }
  const members = nativeTranscriptMembers(states, { ...arrival.input, contentDigest: arrival.contentDigest, text: "", timestamp: null }, sessionId);
  if (!members) return null;
  const { entry } = members[0]!;
  // The CLI may re-encode an image; its text and image count stay.
  const same = members.length > 1 ? arrival.contentDigest === nativeMergedContent(members).contentDigest
    : arrival.contentDigest === entry.contentDigest
      || entry.content.images.length > 0 && arrival.input.imageCount === entry.content.images.length && digest(entry.content.text) === arrival.textDigest;
  return same ? members : null;
}

const PAGE_BYTES = 512 * 1024;
/** Longer lines are tool output. An input is bounded well below this. */
const MAX_LINE_BYTES = 32 * 1024 * 1024;
/** Clock and flush slack before an assistant record counts as older than the hand-over. */
const BOUNDARY_SLACK_MS = 60_000;

/** The end of what a read covered, always just past a newline. */
export interface ClaudeTranscriptMark { identity: string; offset: number }

/**
 * Records naming one of `uuids`, read from the end of the transcript backward
 * in pages, off the event loop. The read stops at `after`, the end of an
 * earlier read of the same file, or at the first assistant message written
 * before `since`: nothing older can be about an input handed over later. So a
 * read costs what was written since the hand-over, not the whole history. A
 * line still being written is left for the next read.
 */
export async function readClaudeArrivals(path: string, uuids: ReadonlySet<string>, since: number,
  after?: ClaudeTranscriptMark): Promise<{ arrivals: ClaudeArrival[]; end: ClaudeTranscriptMark }> {
  const handle = await fs.promises.open(path, "r");
  try {
    const stat = await handle.stat({ bigint: true });
    const size = Number(stat.size);
    const identity = `${stat.dev}:${stat.ino}`;
    const floor = after?.identity === identity && after.offset <= size ? after.offset : 0;
    const arrivals: ClaudeArrival[] = [];
    let end = floor;
    let position = size;
    // Null until the newest newline is found, and while a line is too long.
    let tail: Buffer[] | null = null;
    let tailBytes = 0;
    let older = false;
    const wanted = [...uuids];
    const parse = (line: Buffer): Record<string, unknown> | null => {
      try {
        const value: unknown = JSON.parse(line.toString("utf8"));
        return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
      } catch { return null; }
    };
    const visit = (line: Buffer) => {
      if (!line.length || !wanted.some(uuid => line.includes(uuid))) return;
      const record = parse(line);
      const arrival = record && claudeArrival(record);
      if (arrival && (uuids.has(arrival.uuid) || arrival.input?.mergedSendUuids?.some(uuid => uuids.has(uuid)))) arrivals.push(arrival);
    };
    while (position > floor && !older) {
      const start = Math.max(floor, position - PAGE_BYTES);
      const page = Buffer.alloc(position - start);
      for (let filled = 0; filled < page.length;) {
        const { bytesRead } = await handle.read(page, filled, page.length - filled, start + filled);
        if (!bytesRead) throw new Error("Claude transcript was truncated during the read");
        filled += bytesRead;
      }
      let right = page.length;
      let oldestAssistant: Buffer | null = null;
      for (let newline = page.lastIndexOf(10); newline >= 0; newline = newline === 0 ? -1 : page.lastIndexOf(10, newline - 1)) {
        if (end === floor && tail === null && tailBytes === 0) end = start + newline + 1;
        else if (tail) {
          const head = page.subarray(newline + 1, right);
          const line = tail.length ? Buffer.concat([head, ...tail]) : head;
          visit(line);
          if (line.includes('"type":"assistant"')) oldestAssistant = line;
        }
        tail = [];
        tailBytes = 0;
        right = newline;
      }
      if (tail) {
        tailBytes += right;
        if (tailBytes > MAX_LINE_BYTES) tail = null;
        else tail.unshift(page.subarray(0, right));
      }
      if (start === floor && tail) visit(Buffer.concat(tail));
      const at = oldestAssistant && Date.parse(String(parse(oldestAssistant)?.timestamp ?? ""));
      older = typeof at === "number" && at < since - BOUNDARY_SLACK_MS;
      position = start;
    }
    return { arrivals, end: { identity, offset: end } };
  } finally { await handle.close(); }
}

/** Where the last read that found nothing about an input ended. Receipts are
 * polled, and a send may stay unproven for days while its transcript grows. */
const unproven = new Map<string, ClaudeTranscriptMark>();
const MAX_UNPROVEN = 256;

/** Whether the transcript shows that this one persisted input was read. */
export async function claudeInputArrived(path: string, states: readonly ClaudeDeliveryState[],
  target: ClaudeDeliveryState, sessionId: string): Promise<boolean> {
  const since = Date.parse(target.queuedAt ?? "");
  if (!target.native || !Number.isFinite(since)) return false;
  const key = `${path}\0${target.native.inputUuid}`;
  const { arrivals, end } = await readClaudeArrivals(path, new Set([target.native.inputUuid]), since, unproven.get(key));
  unproven.delete(key);
  // A record that does not match yet is read again: the ledger may still change.
  if (!arrivals.length) {
    unproven.set(key, end);
    if (unproven.size > MAX_UNPROVEN) unproven.delete(unproven.keys().next().value!);
  }
  return arrivals.some(arrival => claudeArrivalMembers(states, arrival, sessionId)?.includes(target));
}
