import { createHash } from "node:crypto";
import type http from "node:http";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import ownerChatSchemas from "./fixtures/relay_v1/owner-chat-schemas.json";
import { destinationRelay } from "./ownerDestination.fixture";
import { startTestRelay } from "./testRelay";

/*
 * A Celestia double for relay slices C5–C7. It validates every request query
 * or body it accepts and every answer it gives against the $defs copied from
 * Celestia's relay_v1.json, and mirrors the routes' fence, idempotency and
 * refusal behaviour. All chat content is synthetic.
 */
const ajv = new Ajv2020({ strict: false });
addFormats(ajv);
ajv.addSchema(ownerChatSchemas);
export function validateWire(definition: string, value: unknown) {
  const validate = ajv.getSchema(`${ownerChatSchemas.$id}#/$defs/${definition}`);
  if (!validate) throw new Error(`missing definition ${definition}`);
  if (!validate(value)) throw new Error(`${definition}: ${ajv.errorsText(validate.errors)}`);
}

export const syntheticPrivateChats = [1, 2, 3].map(n => ({ chat_id: 700 + n, title: `Synthetic person ${n}`, username: n === 2 ? null : `synthetic_${n}`,
  last_message_at: `2026-12-1${n}T08:00:00+00:00` }));
export const syntheticBusinessChats = [1, 2].map(n => ({ chat_id: 900 + n, title: `Synthetic customer ${n}`, username: null, can_reply: n === 1,
  last_inbound_at: n === 1 ? "2026-12-18T07:00:00+00:00" : null, window_ends_at: n === 1 ? "2026-12-19T07:00:00+00:00" : null, paused: false }));
const signature = (position: number) => createHash("sha256").update(`synthetic-${position}`).digest("hex");
export const directoryCursorAfter = (chatId: number) => `d1.${chatId}.${signature(chatId)}`;
export const scopedHistoryCursor = (tag: string) => `h1.${tag.repeat(59).slice(0, 59)}`;

export type WireAnswer = { status?: number; body?: unknown; headers?: Record<string, string>; drop?: boolean; raw?: Buffer };
export type OwnerChatExchange = { method: string; path: string; query: string[][]; body: unknown; contentType: string | null; contentLength: number | null };
export type UploadedPart = { name: string; filename: string | null; contentType: string | null; bytes: Buffer };

function multipart(raw: Buffer, contentType: string): UploadedPart[] | null {
  const boundary = /boundary=([^;]+)/.exec(contentType)?.[1];
  if (!boundary) return null;
  const marker = Buffer.from(`--${boundary}`);
  const parts: UploadedPart[] = [];
  let at = raw.indexOf(marker);
  if (at !== 0) return null;
  for (;;) {
    at += marker.length;
    if (raw.subarray(at, at + 4).toString() === "--\r\n" && at + 4 === raw.length) return parts;
    if (raw.subarray(at, at + 2).toString() !== "\r\n") return null;
    const headerEnd = raw.indexOf("\r\n\r\n", at + 2);
    const next = raw.indexOf(Buffer.concat([Buffer.from("\r\n"), marker]), headerEnd);
    if (headerEnd < 0 || next < 0) return null;
    const headers = raw.subarray(at + 2, headerEnd).toString("utf8").split("\r\n");
    const disposition = headers.find(line => line.toLowerCase().startsWith("content-disposition:")) ?? "";
    const name = /; name="([^"]*)"/.exec(disposition)?.[1];
    if (name === undefined) return null;
    parts.push({ name, filename: /; filename="([^"]*)"/.exec(disposition)?.[1] ?? null,
      contentType: headers.find(line => line.toLowerCase().startsWith("content-type:"))?.slice(13).trim() ?? null,
      bytes: raw.subarray(headerEnd + 4, next) });
    at = next + 2;
  }
}

export async function ownerChatDouble() {
  const credential = "c".repeat(43);
  const state = {
    fenceOff: false, requests: 0, exchanges: [] as OwnerChatExchange[], uploads: [] as UploadedPart[][],
    forced: null as WireAnswer | null, forcedOnce: null as WireAnswer | null,
    /** Apply the request, then drop the connection before the answer. */
    dropAfterEffect: false,
    /** Apply the request, then answer with this in place of the service's own answer. */
    replaceAfterEffect: null as WireAnswer | null,
    replies: new Map<string, { digest: string; chat: number; status: string; message_id: number | null; refusal_code?: string }>(),
    writes: new Map<string, { digest: string; saved: { status: "saved"; document_id: number; kind: string; topic_id: number | null } }>(),
    effects: 0, nextDocument: 5000, pinnedUsed: 0, pinnedLimit: 2000,
    memory: [] as Array<{ document_id: number; title: string; content: string; kind: string; topic_id: number | null }>,
    afterResponse: null as (() => void) | null,
  };
  const error = (status: number, code: string, extra: Record<string, unknown> = {}): WireAnswer => {
    const body = { error: { code, message: code.replaceAll("_", " "), ...extra } };
    validateWire("Error", body);
    return { status, body, headers: typeof extra.retry_after_s === "number" ? { "Retry-After": String(extra.retry_after_s) } : {} };
  };
  const ok = (definition: string, body: unknown): WireAnswer => { validateWire(definition, body); state.afterResponse?.(); return { status: 200, body }; };
  const query = (url: URL, integers: string[] = []) => {
    const keys = [...url.searchParams.keys()];
    if (new Set(keys).size !== keys.length) return null;
    return Object.fromEntries([...url.searchParams].map(([key, value]) => [key, integers.includes(key) ? Number(value) : value]));
  };
  const valid = (definition: string, value: unknown) => { try { validateWire(definition, value); return true; } catch { return false; } };

  function handle(req: http.IncomingMessage, body: unknown, raw: Buffer): WireAnswer {
    state.requests++;
    if (state.forcedOnce) { const answer = state.forcedOnce; state.forcedOnce = null; return answer; }
    if (state.forced) return state.forced;
    if (req.headers["delegatus-relay-version"] !== "1") return error(426, "unsupported_version");
    if (req.headers.authorization !== `Bearer ${credential}`) return error(401, "unauthorized");
    const url = new URL(req.url!, "http://double.example");
    const path = url.pathname;
    let match: RegExpExecArray | null;

    if (path === "/v1/targets/first/owner/private" && req.method === "GET") {
      if (state.fenceOff) return error(404, "not_found");
      const q = query(url, ["limit"]);
      if (!q || !valid("OwnerClonePrivateChatsQuery", q)) return error(400, "malformed");
      const after = typeof q.cursor === "string" ? Number(q.cursor.split(".")[1]) : 0;
      const chats = syntheticPrivateChats.filter(chat => chat.chat_id > after && (!q.q || chat.title.toLowerCase().includes(String(q.q).toLowerCase())));
      const page = chats.slice(0, Number(q.limit));
      return ok("OwnerClonePrivateChats", { chats: page, next_cursor: chats.length > page.length ? directoryCursorAfter(page.at(-1)!.chat_id) : null });
    }
    if ((match = /^\/v1\/targets\/first\/owner\/private\/([^/]+)\/messages$/.exec(path)) && req.method === "GET") {
      if (state.fenceOff) return error(404, "not_found");
      const q = query(url, ["limit", "since_message_id", "message_thread_id"]);
      const chat = Number(match[1]);
      if (!q || q.chat_id !== undefined || !valid("OwnerClonePrivateQuery", { ...q, limit: q.limit ?? 50, chat_id: chat })) return error(400, "malformed");
      if (!syntheticPrivateChats.some(entry => entry.chat_id === chat)) return error(404, "not_found");
      const first = q.cursor === undefined;
      const message = (id: number) => ({ message_id: id, sent_at: `2026-12-18T0${id}:00:00Z`, edited_at: null,
        author: { user_id: 10 + id, name: `Synthetic person ${id}`, username: null }, from_assistant: id === 2, thread_id: null,
        reply_to_message_id: null, text: `Synthetic private message ${id}`, media: null, truncated: false });
      return ok("OwnerHistoryPage", { chat_id: chat, title: `Synthetic person ${chat - 700}`, timezone: q.tz, start: "2026-12-18T00:00:00+00:00",
        end: "2026-12-19T00:00:00+00:00", oldest_stored_at: "2026-12-01T00:00:00Z",
        messages: first ? [message(1), message(2)] : [message(3)], next_cursor: first ? scopedHistoryCursor("Pq") : null });
    }
    if (path === "/v1/owner/business/chats" && req.method === "GET") {
      if (state.fenceOff) return error(503, "temporarily_unavailable");
      const q = query(url, ["limit"]);
      if (!q || !valid("OwnerBusinessChatsQuery", q)) return error(400, "malformed");
      const after = typeof q.cursor === "string" ? Number(q.cursor.split(".")[1]) : 0;
      const chats = syntheticBusinessChats.filter(chat => chat.chat_id > after);
      const page = chats.slice(0, Number(q.limit ?? 50));
      return ok("OwnerBusinessChats", { chats: page, next_cursor: chats.length > page.length ? directoryCursorAfter(page.at(-1)!.chat_id) : null });
    }
    if ((match = /^\/v1\/owner\/business\/chats\/([0-9]+)\/replies$/.exec(path)) && req.method === "POST") {
      if (state.fenceOff) return error(503, "temporarily_unavailable");
      const chat = Number(match[1]);
      if (url.search) return error(400, "malformed");
      const type = String(req.headers["content-type"] ?? "");
      let replyId: string, digest: string;
      if (type.startsWith("multipart/form-data")) {
        if (Number(req.headers["content-length"]) !== raw.length) return error(400, "malformed");
        const parts = multipart(raw, type);
        const names = parts?.map(part => part.name).sort();
        if (!parts || JSON.stringify(names) !== JSON.stringify(["file", "proposal"])) return error(400, "malformed");
        const proposalPart = parts.find(part => part.name === "proposal")!, file = parts.find(part => part.name === "file")!;
        if (proposalPart.filename !== null || file.filename === null || file.bytes.length === 0) return error(400, "malformed");
        let proposal: { reply_id?: unknown; content?: unknown; as?: unknown };
        try { proposal = JSON.parse(proposalPart.bytes.toString("utf8")); } catch { return error(400, "malformed"); }
        if (Object.keys(proposal).some(key => !["reply_id", "content", "as"].includes(key)) || typeof proposal.reply_id !== "string"
          || typeof (proposal.content ?? "") !== "string"
          || String(proposal.content ?? "").length > 1024) return error(400, "malformed");
        state.uploads.push(parts);
        const mime = file.contentType ?? "application/octet-stream";
        const prefixes: Record<string, string[]> = { photo: ["image/"], video: ["video/"], animation: ["video/", "image/gif"], audio: ["audio/"], voice: ["audio/"], document: [""] };
        if (proposal.as !== undefined && !(prefixes[String(proposal.as)] ?? []).some(prefix => mime.startsWith(prefix))) return error(415, "file_type_refused");
        replyId = proposal.reply_id; digest = JSON.stringify([proposal.content ?? "", proposal.as ?? null, file.bytes.toString("base64")]);
      } else {
        const proposal = body as { reply_id?: unknown; content?: unknown; document_message_id?: unknown } | null;
        if (!type.startsWith("application/json") || !proposal || Object.keys(proposal).some(key => !["reply_id", "content", "document_message_id"].includes(key))
          || typeof proposal.reply_id !== "string" || typeof proposal.content !== "string" || !proposal.content.trim()) return error(400, "malformed");
        replyId = proposal.reply_id; digest = JSON.stringify([proposal.content, proposal.document_message_id ?? null]);
      }
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(replyId)) return error(400, "malformed");
      const held = state.replies.get(replyId);
      if (held && (held.digest !== digest || held.chat !== chat)) return error(409, "conflict");
      if (!held) { state.effects++; state.replies.set(replyId, { digest, chat, status: "ready", message_id: null }); }
      const reply = state.replies.get(replyId)!;
      return ok("OwnerBusinessReply", { status: reply.status, message_id: reply.message_id, ...(reply.refusal_code ? { refusal_code: reply.refusal_code } : {}) });
    }
    if ((match = /^\/v1\/owner\/business\/chats\/([0-9]+)\/replies\/([^/]+)$/.exec(path)) && req.method === "GET") {
      if (state.fenceOff) return error(503, "temporarily_unavailable");
      const reply = state.replies.get(match[2]!);
      if (!reply || reply.chat !== Number(match[1])) return error(404, "not_found");
      return ok("OwnerBusinessReply", { status: reply.status, message_id: reply.message_id, ...(reply.refusal_code ? { refusal_code: reply.refusal_code } : {}) });
    }
    if ((match = /^\/v1\/targets\/first\/owner\/chats\/(-[0-9]+)\/memory(?:\/(-?[0-9]+))?$/.exec(path))) {
      if (state.fenceOff) return error(503, "temporarily_unavailable");
      const chat = Number(match[1]);
      if (req.method === "POST" && !match[2]) {
        if (url.search || !valid("OwnerChatMemoryWrite", body)) return error(400, "malformed");
        const write = body as { write_key: string; kind: string; title: string; content: string; topic_id?: number | null };
        const digest = JSON.stringify([chat, write.kind, write.title, write.content, write.topic_id ?? null]);
        const held = state.writes.get(write.write_key);
        if (held) return held.digest === digest ? ok("OwnerChatMemorySaved", held.saved) : error(409, "idempotency_conflict");
        if (write.kind === "pinned" && state.pinnedUsed + write.content.length > state.pinnedLimit)
          return error(409, "budget_full", { used: state.pinnedUsed, limit: state.pinnedLimit });
        if (write.kind === "pinned") state.pinnedUsed += write.content.length;
        state.effects++;
        const saved = { status: "saved" as const, document_id: ++state.nextDocument, kind: write.kind, topic_id: write.topic_id ?? null };
        state.memory.push({ document_id: saved.document_id, title: write.title, content: write.content, kind: write.kind, topic_id: saved.topic_id });
        state.writes.set(write.write_key, { digest, saved });
        return ok("OwnerChatMemorySaved", saved);
      }
      if (req.method === "GET" && !match[2]) {
        const q = query(url, []);
        if (!q || Object.keys(q).some(key => !["q", "page", "topic_id"].includes(key))) return error(400, "malformed");
        const topic = q.topic_id === undefined ? null : Number(q.topic_id);
        const entry = (row: typeof state.memory[number]) => ({ document_id: row.document_id, title: row.title, content: row.content.slice(0, 1000),
          truncated: row.content.length > 1000, topic_id: row.topic_id, inherited: false });
        const rows = state.memory.filter(row => row.topic_id === topic && (!q.q || row.title.includes(String(q.q))));
        return ok("OwnerChatMemoryPage", { chat_id: chat, topic_id: topic, pinned: rows.filter(row => row.kind === "pinned").map(entry),
          searchable: rows.filter(row => row.kind === "searchable").map(entry), page: Number(q.page ?? 1), has_more: false });
      }
      if (req.method === "DELETE" && match[2]) {
        const q = query(url, []);
        if (!q || Object.keys(q).some(key => key !== "topic_id")) return error(400, "malformed");
        const id = Number(match[2]);
        const index = state.memory.findIndex(row => row.document_id === id);
        if (index < 0) return error(404, "not_found");
        state.memory.splice(index, 1); state.effects++;
        return ok("OwnerChatMemoryDeleted", { status: "deleted", document_id: id });
      }
    }
    return error(404, "not_found");
  }
  const server = await startTestRelay((req, body, raw) => {
    const url = new URL(req.url!, "http://double.example");
    let answer = handle(req, body, raw ?? Buffer.alloc(0));
    if (state.dropAfterEffect) { state.dropAfterEffect = false; answer = { drop: true }; }
    if (state.replaceAfterEffect) { answer = state.replaceAfterEffect; state.replaceAfterEffect = null; }
    state.exchanges.push({ method: req.method!, path: url.pathname, query: [...url.searchParams], body,
      contentType: req.headers["content-type"] ?? null, contentLength: req.headers["content-length"] ? Number(req.headers["content-length"]) : null });
    return answer;
  });
  const relay = { ...destinationRelay(), api_base: `${server.origin}/v1`, credential };
  return { ...server, relay, state };
}
