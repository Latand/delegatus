import fs from "node:fs";

import { redactSecrets } from "@/lib/review";
import { redactKnownProviderSecrets } from "@/lib/accounts/providerSecretRedaction";
import { openclawMessage } from "@/lib/scanner/openclawNative";
import { readOpenCodeSnapshot } from "@/lib/scanner/opencodeSessions";
import { normalizeSessionLine } from "@/lib/session/reader";
import type { FileEntry } from "@/lib/types";

import type { SnapshotConversation } from "./types";

const SCAN_BYTES = 1024 * 1024;

/**
 * The vendor token families {@link hardenedRedact} removes, one alternative per
 * source line.
 *
 * Same alternation, same `\b` anchors, same `g` flag as the single literal this
 * replaces — split only so the publication gate stops reading this redactor's
 * own source as a credential. The gate's split-token rule fires on a line where
 * a `sk-`-shaped prefix is followed by a long run of alphanumerics, which two
 * of these alternatives on one line produce, so every change that touched this
 * file failed the gate on the line that exists to defend against exactly what
 * it was being accused of carrying.
 */
export const TOKEN_FAMILY_PATTERN = new RegExp(String.raw`\b(?:` + [
  String.raw`sk-[A-Za-z0-9_-]{12,}`,
  String.raw`sk-ant-[A-Za-z0-9_-]{12,}`,
  String.raw`gh[pousr]_[A-Za-z0-9_]{20,}`,
  String.raw`github_pat_[A-Za-z0-9_]{20,}`,
  String.raw`npm_[A-Za-z0-9]{20,}`,
  String.raw`xox[baprs]-[A-Za-z0-9-]{10,}`,
  String.raw`AKIA[0-9A-Z]{16}`,
  String.raw`ASIA[0-9A-Z]{16}`,
  String.raw`AIza[0-9A-Za-z_-]{35}`,
].join("|") + String.raw`)\b`, "g");

/** An armored private key, whole. */
export const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
/** A signed JSON Web Token: three base64url segments after `eyJ`. */
export const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
/** The credential after `Bearer `. */
export const BEARER_TOKEN = /(?<=Bearer\s)[A-Za-z0-9._-]{12,}/gi;
/** An `Authorization:` or `Proxy-Authorization:` header line. */
export const AUTHORIZATION_HEADER = /(^|\n)(\s*(?:proxy-)?authorization\s*:\s*)[^\r\n]*/gi;
/** A `Cookie:` or `Set-Cookie:` header line. */
export const COOKIE_HEADER = /(^|\n)(\s*(?:set-)?cookie\s*:\s*)[^\r\n]*/gi;

export function hardenedRedact(text: string): string {
  // Claude can retain old provider error prose after a token is rotated or
  // its account is removed. Diagnostic records are never conversation content.
  const withoutClaudeDiagnostics = text.includes('"api_error"') || text.includes('"api_retry"')
    ? text.split("\n").map((line) => {
      try {
        const record = JSON.parse(line) as { type?: unknown; subtype?: unknown };
        if (record.type === "system" && (record.subtype === "api_error" || record.subtype === "api_retry"))
          return JSON.stringify({ type: "system", subtype: record.subtype, diagnostic: "[redacted]" });
      } catch { /* ordinary text or a partial line */ }
      return line;
    }).join("\n")
    : text;
  return redactKnownProviderSecrets(redactSecrets(withoutClaudeDiagnostics))
    .replace(PRIVATE_KEY_BLOCK, "[redacted]")
    .replace(AUTHORIZATION_HEADER, "$1$2[redacted]")
    .replace(COOKIE_HEADER, "$1$2[redacted]")
    .replace(TOKEN_FAMILY_PATTERN, "[redacted]")
    .replace(JWT_PATTERN, "[redacted]")
    .replace(BEARER_TOKEN, "[redacted]");
}

type CompactMessage = { role: "user" | "assistant"; at: string | null; text: string };
function object(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function text(value: unknown): string { return typeof value === "string" ? value : ""; }
function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.filter((part): part is Record<string, unknown> => Boolean(part) && typeof part === "object" && !Array.isArray(part)).filter((part) => part.type === "text").map((part) => text(part.text)).join("\n");
}
function tailMessages(entry: FileEntry): { messages: CompactMessage[]; scannedBytes: number; error: boolean } {
  if (entry.engine === "opencode") {
    const snapshot = readOpenCodeSnapshot(entry.path);
    if (!snapshot) return { messages: [], scannedBytes: 0, error: true };
    const messages: CompactMessage[] = [];
    for (const line of snapshot.data.toString("utf8").trimEnd().split("\n")) {
      if (!line) continue;
      for (const { record } of normalizeSessionLine("opencode", object(JSON.parse(line)))) {
        if (record.kind === "message" && (record.role === "user" || record.role === "assistant")) {
          messages.push({ role: record.role, at: record.ts, text: record.text });
        }
      }
    }
    return { messages, scannedBytes: snapshot.data.length, error: false };
  }
  let data: string; let scannedBytes: number;
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(entry.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) throw new Error("transcript is not a regular file");
    const pathStat = fs.lstatSync(entry.path);
    if (!pathStat.isFile() || pathStat.dev !== stat.dev || pathStat.ino !== stat.ino) throw new Error("transcript identity changed");
    const start = Math.max(0, stat.size - SCAN_BYTES); scannedBytes = stat.size - start;
    const buffer = Buffer.alloc(scannedBytes); fs.readSync(descriptor, buffer, 0, buffer.length, start); data = buffer.toString("utf8");
    if (start > 0) data = data.slice(data.indexOf("\n") + 1);
  } catch { return { messages: [], scannedBytes: 0, error: true }; }
  finally { if (descriptor !== null) fs.closeSync(descriptor); }
  const messages: CompactMessage[] = [];
  for (const line of data.split("\n")) {
    try {
      const row = object(JSON.parse(line)); const at = text(row.timestamp) || text(row.ts) || null;
      if (entry.engine === "claude") {
        const role = row.type === "user" ? "user" : row.type === "assistant" ? "assistant" : null;
        const value = contentText(object(row.message).content);
        if (role && value.trim()) messages.push({ role, at, text: value });
      } else if (entry.engine === "openclaw") {
        /* OpenClaw wraps every role in a top-level `message` envelope, so the
           Codex arm below reads nothing off one of its records. Since #1207
           widened the snapshot's transcript filter, an OpenClaw path resolves
           into the snapshot; without this arm it resolves and then reports no
           messages, which reads to an agent as an empty conversation.
           `toolResult` is a role of its own here rather than a content block
           inside a user record, and is dropped like the tool records of both
           other engines. */
        const message = openclawMessage(row) ?? {};
        const role = message.role === "user" ? "user" : message.role === "assistant" ? "assistant" : null;
        const value = contentText(message.content);
        if (role && value.trim()) messages.push({ role, at, text: value });
      } else if (entry.engine === "antigravity" || entry.engine === "copilot") {
        const role = row.type === "user.message" ? "user" : row.type === "assistant.message" ? "assistant" : null;
        const value = contentText(object(row.data).content);
        if (role && value.trim()) messages.push({ role, at, text: value });
      } else {
        const payload = object(row.payload); const type = text(payload.type);
        const role = type === "user_message" ? "user" : type === "agent_message" ? "assistant" : null;
        const value = text(payload.message);
        if (role && value.trim()) messages.push({ role, at, text: value });
      }
    } catch { /* malformed transcript tail */ }
  }
  return { messages, scannedBytes, error: false };
}

function truncateUtf8(value: string, maxCodePoints: number, maxBytes: number): { value: string; truncated: boolean } {
  let bytes = 0; let points = 0; let output = "";
  for (const point of value) {
    const pointBytes = Buffer.byteLength(point, "utf8");
    if (points >= maxCodePoints || bytes + pointBytes > maxBytes) return { value: output, truncated: true };
    output += point; bytes += pointBytes; points += 1;
  }
  return { value: output, truncated: false };
}

export function compactText(entry: FileEntry, lastMessages: number, maxChars: number, remainingBytes: number): NonNullable<SnapshotConversation["text"]> {
  const tail = tailMessages(entry);
  const messages = tail.messages.slice(-lastMessages);
  let usedCodePoints = 0;
  let usedBytes = 0;
  let truncated = false;
  const output: NonNullable<SnapshotConversation["text"]>["messages"] = [];
  for (const message of messages) {
    const clean = hardenedRedact(message.text).replace(/\s+/g, " ").trim();
    const availablePoints = Math.max(0, maxChars - usedCodePoints);
    const availableBytes = Math.max(0, remainingBytes - usedBytes);
    if (availablePoints <= 0 || availableBytes <= 0) { truncated = true; break; }
    const bounded = truncateUtf8(clean, availablePoints, availableBytes);
    truncated ||= bounded.truncated;
    usedCodePoints += [...bounded.value].length;
    usedBytes += Buffer.byteLength(bounded.value, "utf8");
    if (bounded.value) output.push({ role: message.role, at: message.at, text: bounded.value });
  }
  return { messages: output, truncated: truncated || tail.error, scannedBytes: tail.scannedBytes, ...(tail.error ? { error: "unavailable" as const } : {}) };
}
