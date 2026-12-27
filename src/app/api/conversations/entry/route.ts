import path from "node:path";

import { readConversationEntry } from "@/lib/agent/registry";
import { describeEntry } from "@/lib/scanner/entry";
import { memberTranscriptProject } from "@/lib/team/workspaceAccess";
import { requestWorkspaceScope, workspaceDenied, workspaceRoute } from "@/lib/team/workspaceRoute";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEADLINE_MS = 2_000;
const MAX_REFERENCE_BYTES = 4_096;
const MAX_QUERY_BYTES = 16_384;
const MAX_ANSWER_BYTES = 65_536;
const headers = { "content-type": "application/json", "cache-control": "private, no-store" };

const refusal = (status: number, error: string) => new Response(JSON.stringify({ error }), { status, headers });
const unavailable = () => refusal(503, "conversation unavailable");
const missing = () => refusal(404, "conversation not found");
const denied = () => {
  const response = workspaceDenied("conversation-entry");
  response.headers.set("cache-control", headers["cache-control"]);
  return response;
};

/** Exactly one identity: a durable id or alias, or a transcript path. */
function reference(url: URL): { conversationId: string } | { path: string } | null {
  if (Buffer.byteLength(url.search) > MAX_QUERY_BYTES || url.searchParams.size !== 1) return null;
  try { decodeURIComponent(url.search); } catch { return null; }
  const [key, value] = [...url.searchParams][0]!;
  if (!value || value !== value.trim() || Buffer.byteLength(value) > MAX_REFERENCE_BYTES || /\p{Cc}/u.test(value)) return null;
  if (key === "conversationId" && /^conversation_[\w-]+$/.test(value)) return { conversationId: value };
  if (key === "path" && path.isAbsolute(value) && path.normalize(value) === value && value.endsWith(".jsonl")) return { path: value };
  return null;
}

async function readEntry(request: Request, signal: AbortSignal): Promise<Response> {
  const asked = reference(new URL(request.url));
  if (!asked) return refusal(400, "one conversationId or path is required");
  const target = await readConversationEntry(asked, signal);
  if (target.kind === "missing" || target.kind === "legacy" && !target.allowed) return missing();
  if (target.kind === "pending") return refusal(409, "conversation is starting");
  const entry = await describeEntry(target, signal);
  if (!entry) return missing();
  // The gate admitted the reference; the answer names a file, so it is the
  // file's own project that has to be readable, now and after the last read.
  const allowed = () => {
    const scope = requestWorkspaceScope(request);
    return !scope || scope.owner || memberTranscriptProject(entry.project) && scope.access(entry.project) !== "none";
  };
  if (!allowed()) return denied();
  const current = await readConversationEntry(asked, signal);
  const moved = current.kind !== target.kind || current.path !== target.path
    || current.kind === "ready" && target.kind === "ready" && (current.id !== target.id || current.generation !== target.generation
      || JSON.stringify(current.ownership) !== JSON.stringify(target.ownership));
  if (moved || !await entry.unchanged()) return unavailable();
  if (!allowed()) return denied();
  let body = JSON.stringify({ file: entry.file, attention: entry.attention });
  if (Buffer.byteLength(body) > MAX_ANSWER_BYTES) {
    delete entry.file.pendingQuestion;
    delete entry.file.plan;
    delete entry.file.goal;
    body = JSON.stringify({ file: entry.file, attention: { complete: false } });
  }
  return Buffer.byteLength(body) > MAX_ANSWER_BYTES ? unavailable() : new Response(body, { headers });
}

/** One conversation by identity, without a board build. A caller always hears
    back by the deadline; an answer that is late or half-read says unavailable,
    and only a confirmed absence says missing. */
export const GET = workspaceRoute("/api/conversations/entry", (request: Request) =>
  withViewerOperation("conversation.entry", async () => {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(DEADLINE_MS)]);
    const late = new Promise<Response>(resolve => signal.addEventListener("abort", () => resolve(unavailable()), { once: true }));
    return Promise.race([readEntry(request, signal).catch(unavailable), late]);
  }));
