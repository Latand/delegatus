import { NextResponse, type NextRequest } from "next/server";

import { callerConversationId } from "@/lib/agent/operatorAuthority";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { loadPrototypeTask } from "@/lib/tasks/store";
import { SECRET_NEXT_STEP, secretRequestAgentView } from "./agentView";
import { authorizeSecretCaller, secretCallerWorld, type SecretCallerWorld } from "./caller";
import { SecretDestinationOutsideRoots } from "./destination";
import { kickSecretOutcome } from "./outcome";
import { createSecretRequest, findSecretRequestRecord, secretRequestId, secretRequestRecords, type CreateSecretRequest } from "./store";
import { SecretRequestError, secretError, type SecretRefusal, type SecretRequestRecord, type SecretState } from "./types";
import { isSecretRequestId } from "./view";
import { readSecretRequest, withdrawSecretRequest } from "./write";

/*
 * The agent routes behind `request_secret` and `read_secret_request` (§4).
 * The caller is the conversation its spawn capability names; nothing in the
 * body can name another. Answers are built from record fields alone.
 */

const BODY_LIMIT = 32 * 1024;
const LIST_LIMIT = 20;
const CREATE_KEYS = new Set(["clientRequestId", "purpose", "destination", "format", "minLength", "expiresInMinutes", "taskId"]);
const STATES: readonly SecretState[] = ["pending", "writing", "entered", "cancelled", "expired"];

const MESSAGES: Partial<Record<SecretRefusal, string>> = {
  secret_caller_not_allowed: "Only this project's orchestrator and the agents it launched may ask for a secret. Ask the project's orchestrator to make the request.",
  secret_request_not_found: "No secret request with that id is readable by this caller.",
  secret_request_input: "The request arguments are invalid; see the tool schema.",
  secret_destination_name: "A path component holds a control or bidirectional formatting character, or is .git.",
  secret_destination_private: "The destination lies in a private area (a tool home, a config directory or Delegatus state).",
  secret_destination_link: "The destination is a symbolic link, or its parent resolves outside the allowed folders.",
  secret_destination_exists: "The file exists; pass replace: true to replace it.",
  secret_destination_not_replaceable: "The existing file cannot be replaced (executable, over 64 KiB, hard-linked, not a regular file or owned by another user).",
  secret_destination_tracked: "Git tracks the destination; a secret is never written into a tracked file.",
  secret_destination_not_ignored: "The destination is inside a git work tree and its ignore rules do not ignore it. Add an ignore rule, then ask again with a new clientRequestId.",
  secret_parent_missing: "The parent directory does not exist; Delegatus creates no directories. Create it, then ask again with a new clientRequestId.",
  secret_env_file_name: "An env destination must be named .env, .env.<suffix> or <name>.env.",
  secret_env_key_invalid: "The key must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$.",
  secret_env_key_duplicated: "The .env file defines the key more than once.",
  secret_env_unparsed: "The .env file cannot be scanned (an unterminated quote, or over 1 MiB).",
  secret_too_many_open: "Too many requests are waiting: 3 per asking conversation, 10 per project.",
  secret_not_pending: "The request no longer waits.",
  secret_expired: "The request expired.",
  idempotency_conflict: "This clientRequestId was used with different arguments.",
  staging: "A staging release cannot take secret requests.",
};

function status(code: SecretRefusal): number {
  switch (code) {
    case "secret_caller_not_allowed": return 403;
    case "secret_request_not_found": return 404;
    case "secret_request_input": case "secret_env_file_name": case "secret_env_key_invalid": return 400;
    case "secret_request_unavailable": return 503;
    default: return 409;
  }
}

function json(body: unknown, init = 200) {
  return NextResponse.json(body, { status: init, headers: { "cache-control": "private, no-store" } });
}

async function refusal(error: unknown, route: string) {
  const { code } = secretError(error, "secret_request_unavailable");
  console.info(`[secret-request] ${route} refused ${code}`);
  const message = error instanceof SecretDestinationOutsideRoots ? await error.retryMessage()
    : MESSAGES[code] ?? `Secret request refused: ${code}.`;
  return json({ error: message, code }, status(code));
}

async function body(request: NextRequest): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > BODY_LIMIT) throw new SecretRequestError("secret_request_input");
  const text = await request.text();
  if (text.length > BODY_LIMIT) throw new SecretRequestError("secret_request_input");
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new SecretRequestError("secret_request_input"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SecretRequestError("secret_request_input");
  return parsed as Record<string, unknown>;
}

function caller(request: NextRequest): string {
  const id = callerConversationId(request);
  if (!id) throw new SecretRequestError("secret_caller_not_allowed");
  return id;
}

/** POST /api/secret-requests: create a request, or withdraw one of the caller's own. */
export async function secretRequestsPOST(request: NextRequest, world: () => SecretCallerWorld = secretCallerWorld): Promise<NextResponse> {
  const rejected = rejectCrossOrigin(request);
  if (rejected) return rejected;
  try {
    const conversationId = caller(request);
    const input = await body(request);
    if (typeof input.clientRequestId !== "string" || !input.clientRequestId) throw new SecretRequestError("secret_request_input");
    if (input.cancelRequestId !== undefined) {
      if (Object.keys(input).some(key => key !== "clientRequestId" && key !== "cancelRequestId")
        || typeof input.cancelRequestId !== "string" || !isSecretRequestId(input.cancelRequestId)) {
        throw new SecretRequestError("secret_request_input");
      }
      const withdrawn = await withdrawSecretRequest(input.cancelRequestId, conversationId).catch(error => {
        if (error instanceof SecretRequestError && error.code === "secret_expired") kickSecretOutcome(input.cancelRequestId as string);
        throw error;
      });
      return json(secretRequestAgentView(withdrawn));
    }
    if (Object.keys(input).some(key => !CREATE_KEYS.has(key))) throw new SecretRequestError("secret_request_input");
    const view = world();
    /* A caller that may no longer ask (a replaced seat, or an agent it
       launched) is still answered with the request it already made under this
       key; the store compares the arguments and creates nothing. */
    const earlier = findSecretRequestRecord(secretRequestId(conversationId, input.clientRequestId));
    let admitted: Pick<SecretRequestRecord, "project" | "requester">;
    try { admitted = authorizeSecretCaller(conversationId, view); }
    catch (error) { if (!earlier) throw error; admitted = earlier; }
    if (input.taskId !== undefined) {
      const task = typeof input.taskId === "string" && input.taskId ? loadPrototypeTask(input.taskId) : null;
      if (!task || view.canonical(task.project) !== admitted.project) throw new SecretRequestError("secret_request_input");
    }
    const record = await createSecretRequest(admitted, input as unknown as CreateSecretRequest);
    return json({ ...secretRequestAgentView(record), next: SECRET_NEXT_STEP });
  } catch (error) {
    return refusal(error, "create");
  }
}

function visible(record: SecretRequestRecord, conversationId: string, seatProject: string | null, world: SecretCallerWorld): boolean {
  return record.requester.conversationId === conversationId
    || (seatProject !== null && world.canonical(record.project) === seatProject);
}

/** POST /api/secret-requests/read: one request by id, or the caller's list.
 * The project's seat reads every request of its project. A read records
 * expiry and settles an interrupted write; it never answers a value. */
export async function secretRequestsReadPOST(request: NextRequest, world: () => SecretCallerWorld = secretCallerWorld): Promise<NextResponse> {
  const rejected = rejectCrossOrigin(request);
  if (rejected) return rejected;
  try {
    const conversationId = caller(request);
    const input = await body(request);
    const view = world();
    const own = view.conversation(conversationId);
    const project = own?.project ? view.canonical(own.project) : null;
    const seatProject = project && view.seat(project) === conversationId ? project : null;
    const shown = (record: SecretRequestRecord) => secretRequestAgentView(record, record.requester.conversationId !== conversationId);
    if (input.requestId !== undefined) {
      if (Object.keys(input).some(key => key !== "requestId") || typeof input.requestId !== "string" || !isSecretRequestId(input.requestId)) {
        throw new SecretRequestError("secret_request_input");
      }
      const found = findSecretRequestRecord(input.requestId);
      if (!found || !visible(found, conversationId, seatProject, view)) throw new SecretRequestError("secret_request_not_found");
      const current = await readSecretRequest(found.id) ?? found;
      kickSecretOutcome(found.id);
      return json(shown(current));
    }
    const { state, limit = LIST_LIMIT } = input;
    if (Object.keys(input).some(key => key !== "state" && key !== "limit")
      || (state !== undefined && !STATES.includes(state as SecretState))
      || !Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > LIST_LIMIT) {
      throw new SecretRequestError("secret_request_input");
    }
    const now = Date.now();
    const rows = [...await secretRequestRecords()].filter(row => visible(row, conversationId, seatProject, view));
    const settled = await Promise.all(rows.map(async row => {
      if ((row.state === "pending" && row.expiresAt <= now) || row.state === "writing") {
        const current = await readSecretRequest(row.id, now, 100).catch(() => row) ?? row;
        if (current.state !== row.state) kickSecretOutcome(row.id);
        return current;
      }
      return row;
    }));
    const requests = settled.filter(row => state === undefined || row.state === state)
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      .slice(0, limit as number).map(shown);
    return json({ requests });
  } catch (error) {
    return refusal(error, "read");
  }
}
