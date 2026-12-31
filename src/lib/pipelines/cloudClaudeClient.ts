import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AccountContext } from "@/lib/accounts/contracts";
import { cloudModelUsage, type CloudSessionUsage } from "@/lib/activity/tokenUsage";
import { claudeManagedEnvironment } from "@/lib/accounts/claude";
import { resolveBinary } from "@/lib/agent/cli";
import { prepareClaudeCloudTask, ClaudeTaskError, CLAUDE_TASK_REASONS, claudeTaskStep, type ClaudeTaskProvider } from "@/lib/projects/claudeCloudTasks";
import type { CloudEnvironmentPreparation, PrepareCloudEnvironmentInput } from "@/lib/projects/codexCloudEnvironments";
import { cloudInputTurn, splitCloudInput } from "./cloudStageInput";
import { CloudSubmissionNotStartedError } from "./cloudHostedClient";
import { HostedCloudError, HostedLoginChanged, HostedRateLimit, HostedSessionGone, HostedSignedOut, HostedSubmitterUnknown, HostedUnreadableReply, retryAfterMs, withoutSecrets } from "./cloudHostedErrors";
import { boundedJson } from "./cloudReply";
import { fencedBlocks } from "./verdict";
import { CLAUDE_SUBMISSION_FORMAT, type CloudStageClient, type CloudStageSubmitInput, type CloudSignIn, type CloudSubmissionReceipt, type CloudTaskAccess, type CloudTranscriptPage } from "./cloudStage";

/* A Claude Code cloud session on the account's subscription login. The login
 * is read into memory per operation, the way the installed CLI's own /schedule
 * tool sends it; no API key path exists. The shapes read here were observed on
 * live sessions, listed in docs/design/claude-code-cloud.md §1.14. */

const API = "https://api.anthropic.com";
const TRIGGERS_BETA = "ccr-triggers-2026-01-30";
const EVENTS_PAGE = 500;
const EVENT_PAGES = 40;
const SEND_DEADLINE_MS = 25_000;
const OUTCOME_WINDOW_MS = 10 * 60_000;
const CLOCK_ALLOWANCE_MS = 60_000;
const READ_DEADLINE_MS = 20_000;
export const CLAUDE_SUBMISSION_RECOVERY_MS = 20_000;
const CANDIDATES_PER_READ = 5;
const DIFF_BLOCK_BYTES = 2_000;
const DIFF_BLOCKS_PER_COMMAND = 10;
const DIFF_LIMIT_BYTES = 16 * 1024 * 1024;
const TRANSCRIPT_LIMIT_BYTES = 16 * 1024 * 1024;
/** A follow-up of 129,939 bytes arrived whole. A session reads one message in one turn, so fewer parts are safer. */
const PART_BYTES = 120_000;
const INPUT_MISMATCH = "Claude Cloud recovered input differs from its saved digest";
const UNKNOWN_FORMAT = "Claude Cloud submission was saved in a format this version does not know";
const TERMINAL_STATUSES = new Set(["failed", "cancelled", "canceled", "archived"]);
/** The two errors seen to leave nothing queued. Any other refusal may have landed. */
const NOTHING_QUEUED = /invalid session ID|need a claude\.ai sign-in|is not a cloud session ID/;

type Row = Record<string, unknown>;
export type ClaudeLogin = { accessToken: string; organization: string; expiresAt: number; accountUuid?: string;
  /** The plan the sign-in's own credential names. */
  plan?: string };
/** Whom the login's own files name, token or not. */
export type ClaudeIdentity = "nobody" | "unknown" | { organization?: string; accountUuid?: string };
/** Plans of one person. Their organization has no second user who could have submitted a task. */
const INDIVIDUAL_PLANS = new Set(["pro", "max", "ultra"]);
/** The events that open a session: the assignment's parts are among them. */
const PROOF_EVENTS = 100;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export type ClaudeSendOutcome = { state: "queued" } | { state: "refused"; detail: string } | { state: "unknown" };
export type ClaudeCloudDependencies = {
  fetch: typeof fetch;
  readLogin: (account: AccountContext) => Promise<ClaudeLogin | null>;
  readIdentity: (account: AccountContext) => Promise<ClaudeIdentity>;
  send: (input: { account: AccountContext; sessionId: string; text: string; signal: AbortSignal }) => Promise<ClaudeSendOutcome>;
  random: () => string;
  now: () => number;
  sleep: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  /** Test seam; production admission queues the complete allowed project pool. */
  queueTaskPreparation?: (project: string, assertCurrent: () => void) => void;
};
/** `sentBy` is the row's own record of the account that sent the message. */
type Event = { sequence: number; type: string; payload: Row; at?: number; source?: string; sentBy?: string };
type Read = "events" | "session" | "session list";

const record = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
/** What a reply must hold to say anything; a list of sessions is judged by its caller. */
const HOLDS: Record<Read, (body: Row) => boolean> = {
  /* An empty page is an answer, and so is an unknown event type. A row without its envelope is not: dropping
   * one can hide a background task's start or the receipt, so the whole page is unreadable. */
  events: body => Array.isArray(body.data) && body.data.every(row => {
    const sequence = record(row).sequence_num;
    return (typeof sequence === "number" || typeof sequence === "string" && !!sequence.trim()) && Number.isFinite(Number(sequence))
      && typeof record(record(row).payload).type === "string";
  }),
  session: body => { const status = record(body.response_shape ?? body).status; return typeof status === "string" && !!status.trim(); },
  "session list": () => true,
};
const KEY_NAMES = 8;
/** Field names of the shapes read here and of error envelopes. Any other key may
 * be an id or a person's name, so it is only counted. */
const SCHEMA_KEYS = new Set(["code", "config", "created_at", "data", "detail", "error", "events", "has_more", "id", "message", "next_cursor", "object",
  "reason", "request_id", "response_shape", "resume_cursor", "resume_token", "status", "title", "type", "updated_at"]);
/** What came back, with none of it: the JSON type, and for an object its known field names. */
function replyShape(value: unknown): string {
  if (value === null || typeof value !== "object") return `JSON ${value === null ? "null" : typeof value}`;
  if (Array.isArray(value)) return "JSON array";
  const keys = Object.keys(value), named = keys.filter(key => SCHEMA_KEYS.has(key)).slice(0, KEY_NAMES);
  const more = keys.length - named.length;
  return `JSON object with keys ${named.join(", ") || "none named"}${more ? ` and ${more} more` : ""}`;
}
const unreadable = (read: Read, status: number, found: string) =>
  new HostedUnreadableReply(`Claude Cloud ${read} read returned an unreadable reply (HTTP ${status}, ${found})`);
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
/** Inputs one journal holds; its parts are at most as many. */
const INPUT_PARTS = 100;
const partToken = (nonce: string, part: number) => sha256(`${nonce}:part:${part}`).slice(0, 32);
const never = (message: string, category: HostedCloudError["category"]) => new CloudSubmissionNotStartedError(message, category);

export const CLAUDE_CLOUD_SEND_ARGS = (sessionId: string) => ["-p", "--cloud", sessionId, "--output-format", "json"];

const claudeConfigFile = (account: AccountContext) => path.basename(account.home) === ".claude" ? path.join(path.dirname(account.home), ".claude.json") : path.join(account.home, ".claude.json");
/** The account's own login files. Anything else, an API key included, is no login here. */
async function readAccountLogin(account: AccountContext): Promise<ClaudeLogin | null> {
  try {
    const { accessToken, expiresAt, subscriptionType } = record(record(JSON.parse(await fs.readFile(path.join(account.home, ".credentials.json"), "utf8"))).claudeAiOauth);
    const { organizationUuid: organization, accountUuid } = record(record(JSON.parse(await fs.readFile(claudeConfigFile(account), "utf8"))).oauthAccount);
    if (typeof accessToken !== "string" || !accessToken || typeof organization !== "string" || !organization) return null;
    return { accessToken, organization, expiresAt: Number(expiresAt) || 0, ...(typeof accountUuid === "string" && accountUuid ? { accountUuid } : {}), ...(typeof subscriptionType === "string" ? { plan: subscriptionType } : {}) };
  } catch { return null; }
}

/** The configuration file keeps the name while the token is expired or gone, so kept steps need no usable login. */
async function readAccountIdentity(account: AccountContext): Promise<ClaudeIdentity> {
  const file = async (name: string) => {
    try { return record(JSON.parse(await fs.readFile(name, "utf8"))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
  };
  try {
    const { organizationUuid, accountUuid } = record((await file(claudeConfigFile(account))).oauthAccount);
    if (typeof organizationUuid === "string" && organizationUuid) return { organization: organizationUuid, ...(typeof accountUuid === "string" && accountUuid ? { accountUuid } : {}) };
    return record((await file(path.join(account.home, ".credentials.json"))).claudeAiOauth).accessToken ? {} : "nobody";
  } catch { return "unknown"; }
}

/** Text goes on stdin so stage input never reaches an argument list. D1 documents
 * `{ok}` JSON for a send and stderr without JSON for a configuration error. */
export function claudeCliSender(binary: string): ClaudeCloudDependencies["send"] {
  return ({ account, sessionId, text, signal }) => new Promise(resolve => {
    const child = spawn(binary, CLAUDE_CLOUD_SEND_ARGS(sessionId), { cwd: os.tmpdir(), detached: true, stdio: ["pipe", "pipe", "pipe"], env: claudeManagedEnvironment(account.home) });
    let out = "", err = "", finished = false, killed = false;
    const stop = () => {
      killed = true;
      try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    };
    const timer = setTimeout(stop, SEND_DEADLINE_MS);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    const settle = (outcome: ClaudeSendOutcome) => {
      if (finished) return;
      finished = true; clearTimeout(timer); signal.removeEventListener("abort", stop); resolve(outcome);
    };
    child.stdout.on("data", chunk => { if (out.length < 65_536) out += String(chunk); });
    child.stderr.on("data", chunk => { if (err.length < 4_096) err += String(chunk); });
    child.stdin.on("error", () => undefined);
    child.on("error", error => settle((error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "refused", detail: "the claude CLI is not installed" } : { state: "unknown" }));
    child.on("close", code => {
      if (killed) return settle({ state: "unknown" });
      try {
        const reply = record(JSON.parse(out));
        if (reply.ok === true) return settle({ state: "queued" });
        if (reply.ok === false) return settle(typeof reply.error === "string" && NOTHING_QUEUED.test(reply.error) ? { state: "refused", detail: reply.error.slice(0, 500) } : { state: "unknown" });
      } catch { /* no JSON: decided below */ }
      const first = err.trim().split("\n")[0] ?? "";
      settle(code && NOTHING_QUEUED.test(first) ? { state: "refused", detail: first.slice(0, 500) } : { state: "unknown" });
    });
    child.stdin.end(text);
  });
}

const defaultDependencies = (): ClaudeCloudDependencies => ({
  fetch, readLogin: readAccountLogin, readIdentity: readAccountIdentity, send: input => claudeCliSender(resolveBinary("claude"))(input), random: () => randomBytes(16).toString("hex"), now: () => Date.now(),
  sleep: (milliseconds, signal) => new Promise(resolve => {
    const timer = setTimeout(resolve, milliseconds);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  }),
});

/** Claude model aliases report the catalogue id they resolve to. */
export function sameClaudeModel(reported: string, requested: string): boolean {
  return reported === requested || (/^[a-z]+$/.test(requested) && reported.startsWith(`claude-${requested}-`));
}

function neverOpened(error: unknown): boolean {
  const code = String(record(error).code ?? record(record(error).cause).code ?? "");
  return ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ConnectionRefused", "FailedToOpenSocket", "DNSException"].includes(code);
}

function userText(event: Event): string | null {
  const content = record(event.payload.message).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const texts = content.filter(block => record(block).type === "text").map(block => String(record(block).text ?? ""));
  return texts.length ? texts.join("\n") : null;
}

function assistantText(event: Event): string | null {
  const content = record(event.payload.message).content;
  if (!Array.isArray(content)) return null;
  const texts = content.filter(block => record(block).type === "text").map(block => String(record(block).text ?? ""));
  return texts.length ? texts.join("\n") : null;
}

/** A queued message joins the running turn or starts its own; either way the
 * turn's result lists it, which is what ends the turn that read it. */
function ownResult(events: Event[], start: number): number {
  const uuid = events[start]?.payload.uuid;
  return events.findIndex((event, index) => index > start && event.type === "result" && readBy(event).includes(uuid));
}

const readBy = (result: Event): unknown[] => [result.payload.user_message_uuid,
  ...(Array.isArray(result.payload.user_message_uuids) ? result.payload.user_message_uuids : [])];

/** A part of this attempt's input as the provider lists it: by its token, or by any token of the attempt's nonce. */
function ownPart(row: Row, nonce: string | null, token: string): boolean {
  const payload = record(row.payload), header = payload.type === "user" ? userText({ sequence: 0, type: "user", payload })?.slice(0, 400) : undefined;
  return header !== undefined && (header.includes(`token ${token},`) || nonce !== null && header.includes(`nonce ${nonce},`));
}

/** A message somebody sent the session: no tool's answer, and nothing the
 * session's own harness wrote to wake or steer it. */
function sentToSession(event: Event): boolean {
  const { payload } = event;
  if (event.type !== "user" || event.source === "worker" || payload.tool_use_result !== undefined || payload.parent_tool_use_id) return false;
  /* An account sent it, whatever its text or payload claims to be. */
  if (event.sentBy) return true;
  if (payload.isSynthetic === true || payload.isMeta === true) return false;
  const origin = typeof payload.origin === "string" ? payload.origin : record(payload.origin).kind;
  const text = userText(event);
  return origin !== "task-notification" && origin !== "task" && text !== null && !text.trimStart().startsWith("<task-notification>");
}

const systemEvent = (event: Event, subtype: string) => event.type === "system" && event.payload.subtype === subtype;
const taskList = (event: Event) => systemEvent(event, "background_tasks_changed") && Array.isArray(event.payload.tasks);

/** Whether background work ran at `events[end]`: the newest full list the
 * session had reported, or nothing, followed by every start and end it reported
 * after that. Ambient tasks are the CLI's own. */
function holdsBackgroundWork(events: Event[], end: number): boolean {
  const known = events.slice(0, end + 1), at = known.findLastIndex(taskList);
  const listed = at < 0 ? [] : known[at]!.payload.tasks as unknown[];
  const open = new Set<unknown>(listed.filter(task => record(task).ambient !== true).map(task => record(task).task_id ?? task));
  for (const event of known.slice(at + 1)) {
    if (systemEvent(event, "task_started") && event.payload.ambient !== true && event.payload.is_backgrounded !== false) open.add(event.payload.task_id);
    else if (systemEvent(event, "task_notification")) open.delete(event.payload.task_id);
  }
  return open.size > 0;
}

/** Whether a turn may be running after the newest `result`: a task reported back and has still to wake
 * the session, or a turn has begun and has not ended. */
function turnInFlight(events: Event[]): boolean {
  return events.slice(events.findLastIndex(event => event.type === "result") + 1).some(event => event.type === "assistant" || event.type === "user"
    || systemEvent(event, "init") || systemEvent(event, "task_notification") && event.payload.ambient !== true);
}

/** A second writer may still be at work in a session whose bound turn failed. */
const mayStillRun = (events: Event[]) => holdsBackgroundWork(events, events.length - 1) || turnInFlight(events) ? { running: true as const } : {};

/** The provider's own result types; any other word, and its prose, stays out of the record. */
const RESULT_ERRORS = new Set(["error_during_execution", "error_max_turns", "error_max_budget_usd", "error_max_structured_output_retries"]);

/** The next turn after the result at `after` that nobody else asked for, with the
 * result in front of it. A turn that answers somebody's follow-up is theirs,
 * wherever the follow-up's event was written. */
function nextOwnTurn(events: Event[], after: number, others: Set<unknown>): { from: number; end: number } {
  let from = after;
  for (let index = after + 1; index < events.length; index++) {
    if (events[index]!.type !== "result") continue;
    if (!readBy(events[index]!).some(uuid => others.has(uuid)) && !events.slice(from + 1, index).some(sentToSession)) return { from, end: index };
    from = index;
  }
  return { from, end: -1 };
}

/** Binds a follow-up: the message opens with the header this client generated for it. A header quoted
 * further down is somebody's text; a whole copy sent later is found after the part itself. */
const carriesPart = (event: Event, token: string) => event.type === "user"
  && new RegExp(`^Input part \\d+/\\d+, nonce [a-f0-9]{32}, token ${token}, sha256 [a-f0-9]{64}\\n`).test(userText(event) ?? "");

/** The session's running totals, from the newest `result` among `events` that
 * reports any: a crashed turn can report nothing. */
function sessionUsage(events: Event[], now: number): CloudSessionUsage | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    if (event.type !== "result") continue;
    const models = cloudModelUsage(event.payload.modelUsage);
    if (models.length) return { at: Number.isFinite(event.at) ? event.at! : now, models };
  }
}

/** The bound turn's totals come from its own result alone: an earlier turn's say nothing about it, so
 * they are unknown when it reports none. While no turn is bound, the session's. */
const turnUsage = (events: Event[], bound: ReturnType<typeof boundTurn>, now: number) =>
  sessionUsage("end" in bound ? [events[bound.end]!] : events, now);

const partHeader = (lead: string, nonce: string, token: string, text: string) => `${lead}, nonce ${nonce}, token ${token}, sha256 ${sha256(text)}`;

/** A message that gives a verdict or tries to, so a malformed one keeps its own reason. */
const answers = (text: string) => fencedBlocks(text).some(block => /"status"\s*:/.test(block.payload));

/** The bound final turn of the part carrying `token`, in event order: its user
 * event, then an assistant message opening with its receipt, then the end of that
 * turn. The turn is the one that read the part. When that turn ends without the
 * answer while background work still runs, the session goes on by itself (#5648),
 * and each later turn nobody else asked for is judged the same way, until one
 * answers, one fails or one ends with nothing running. A session that never
 * reports the end of its work stays pending until the stage's limit.
 * The result is the last message with the receipt: a stop hook can draw a reply
 * without one after it. A message with the receipt and no verdict is a progress
 * note while work still runs, or when a verdict, readable or not, came later
 * without the receipt. `after` stops at the result and starts with its turn, so
 * nothing run earlier or later can stand for the diff it describes. */
function boundTurn(events: Event[], token: string): { state: "pending" } | { state: "failed"; error: string; end: number; running?: true }
  | { state: "completed"; message: string; model: string | null; after: Event[]; end: number } {
  const start = events.findIndex(event => carriesPart(event, token));
  if (start < 0) return { state: "pending" };
  const others = new Set(events.slice(start + 1).filter(sentToSession).map(event => event.payload.uuid).filter(uuid => typeof uuid === "string"));
  /* A queued part's event can precede the end of the turn that was running: that turn is not the part's. */
  const own = ownResult(events, start);
  const from = Math.max(start, events.slice(0, Math.max(own, 0)).findLastIndex(event => event.type === "result"));
  for (let turnEnds = { from, end: own }; turnEnds.end >= 0; turnEnds = nextOwnTurn(events, turnEnds.end, others)) {
    const { from, end } = turnEnds;
    const result = events[end]!, turn = events.slice(from + 1, end);
    if (result.payload.is_error === true || (result.payload.subtype !== undefined && result.payload.subtype !== "success")) {
      const subtype = String(result.payload.subtype);
      return { state: "failed", end, error: `Claude Cloud turn ended with ${RESULT_ERRORS.has(subtype) ? subtype : "an error"}`, ...mayStillRun(events) };
    }
    const working = holdsBackgroundWork(events, end);
    const at = turn.findLastIndex(event => event.type === "assistant" && assistantText(event)?.split("\n")[0]!.trim() === `Receipt ${token}`);
    const receipt = turn[at], later = turn.slice(at + 1);
    const note = receipt && !answers(assistantText(receipt)!) && (working || later.some(event => event.type === "assistant" && answers(assistantText(event) ?? "")));
    if (receipt && !note) {
      const model = record(receipt.payload.message).model;
      return { state: "completed", message: assistantText(receipt)!.split("\n").slice(1).join("\n").trimStart(), model: typeof model === "string" ? model : null, after: turn.slice(0, at), end };
    }
    if (!working) return { state: "failed", end, error: "Claude Cloud session ended its turn without the receipt of the last input part", ...mayStillRun(events) };
  }
  return { state: "pending" };
}

async function claudeLogin(account: AccountContext, dependencies: ClaudeCloudDependencies): Promise<ClaudeLogin> {
  if (account.claudeProvider) throw new ClaudeTaskError("third_party_provider");
  const found = await dependencies.readLogin(account);
  if (!found) throw new ClaudeTaskError("login_missing");
  if (found.expiresAt && found.expiresAt <= dependencies.now()) throw new ClaudeTaskError("login_expired");
  return found;
}

/** A refusal's reason fits here; a longer body is dropped unread and the refusal stands without it. */
const REFUSAL_LIMIT_BYTES = 64 * 1024;
async function claudeUnauthorizedReason(response: Response): Promise<string> {
  const body = record(await boundedJson(response, REFUSAL_LIMIT_BYTES, "Claude Cloud").catch(() => null));
  return record(body.error).reason === "github_token_missing"
    ? `${CLAUDE_TASK_REASONS.github_not_connected}; ${claudeTaskStep("github_not_connected")!.url}` : "Claude Cloud login was refused";
}

const claudePrincipal = (account: AccountContext, auth: ClaudeLogin) => sha256(JSON.stringify([account.home, auth.organization]));
/** Who signed in, not only for which organization. Absent while the login names no user. */
const claudeLoginDigest = (account: AccountContext, auth: Pick<ClaudeLogin, "organization" | "accountUuid">): string | undefined =>
  auth.accountUuid ? sha256(JSON.stringify([account.home, auth.organization, auth.accountUuid])) : undefined;

/** One request on a login already read, so what was checked is what is sent. */
function claudeRequest(dependencies: ClaudeCloudDependencies, auth: ClaudeLogin, signal: AbortSignal, method: string, target: string, body?: unknown): Promise<Response> {
  return dependencies.fetch(`${API}${target}`, { method, redirect: "error",
    headers: { Authorization: `Bearer ${auth.accessToken}`, "Content-Type": "application/json", "anthropic-version": "2023-06-01",
      "x-organization-uuid": auth.organization, "anthropic-beta": target === "/v1/environment_providers" ? "ccr-byoc-2025-07-29" : TRIGGERS_BETA },
    signal: AbortSignal.any([signal, AbortSignal.timeout(READ_DEADLINE_MS)]), ...(body ? { body: JSON.stringify(body) } : {}) });
}

export function createClaudeCloudTaskProvider(overrides: Partial<ClaudeCloudDependencies> = {}): ClaudeTaskProvider {
  const dependencies = { ...defaultDependencies(), ...overrides };
  return {
    identity: async account => { const auth = await claudeLogin(account, dependencies); return claudePrincipal(account, auth); },
    request: async (account, signal, method, target, body, fence) => {
      const auth = await claudeLogin(account, dependencies);
      if (fence && claudePrincipal(account, auth) !== fence.principal) throw new Error("Claude preparation principal changed");
      fence?.assertCurrent();
      target = target.replace("/organizations/current/", `/organizations/${encodeURIComponent(auth.organization)}/`);
      return claudeRequest(dependencies, auth, signal, method, target, body);
    },
  };
}

export function createClaudeCloudStageClient(overrides: Partial<ClaudeCloudDependencies> = {}): CloudStageClient {
  const dependencies = { ...defaultDependencies(), ...overrides };

  const provider = createClaudeCloudTaskProvider(dependencies);
  const login = (account: AccountContext) => claudeLogin(account, dependencies);
  const request = provider.request;
  type RequestFence = { principal: string; assertCurrent: () => void };

  async function read(account: AccountContext, signal: AbortSignal, target: string, what: Read, fence?: RequestFence): Promise<Row> {
    return answered(() => request(account, signal, "GET", target, undefined, fence), what);
  }
  /** `maxBytes` belongs to the conversation window: no body it is refused or answered with is read past it. */
  async function answered(send: () => Promise<Response>, what: Read, maxBytes?: number): Promise<Row> {
    let response: Response;
    try { response = await send(); }
    catch (error) {
      if (error instanceof HostedCloudError) throw error;
      throw new HostedCloudError("Claude Cloud read failed", "unavailable");
    }
    if (response.status === 401) {
      const reason = await claudeUnauthorizedReason(response);
      throw new HostedCloudError(reason, reason.includes("GitHub") ? "cloud-limit" : "account-limit");
    }
    if (!response.ok && maxBytes !== undefined) await response.body?.cancel().catch(() => undefined);
    if (maxBytes !== undefined && (response.status === 404 || response.status === 410)) throw new HostedSessionGone(`Claude Cloud read answered ${response.status}`, "invalid");
    if (response.status === 429) throw new HostedRateLimit("Claude Cloud read answered 429", "unavailable", retryAfterMs(response.headers.get("retry-after"), dependencies.now()));
    if (response.status >= 500) throw new HostedCloudError(`Claude Cloud read answered ${response.status}`, "unavailable");
    if (!response.ok) throw new HostedCloudError(`Claude Cloud read answered ${response.status}`, "invalid");
    let parsed: unknown;
    if (maxBytes !== undefined) parsed = await boundedJson(response, maxBytes, "Claude Cloud");
    else {
      let body: string;
      try { body = await response.text(); }
      catch { throw new HostedUnreadableReply(`Claude Cloud ${what} read failed while reading its body (HTTP ${response.status})`); }
      try { parsed = JSON.parse(body) as unknown; }
      catch { throw unreadable(what, response.status, body.trim() ? "body is not JSON" : "empty body"); }
    }
    if (!parsed || typeof parsed !== "object" || !HOLDS[what](parsed as Row)) {
      throw unreadable(what, response.status, maxBytes !== undefined && parsed === null ? "no JSON body" : replyShape(parsed));
    }
    return parsed as Row;
  }

  /** Newest first on the wire; `until` stops the walk back once the page holds what is needed. A walk that
   * runs out of pages with more behind it has no history to judge by, so it is refused. */
  async function eventsBack(account: AccountContext, signal: AbortSignal, sessionId: string, until: (events: Event[]) => boolean, fence?: RequestFence): Promise<Event[]> {
    const seen: Event[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < EVENT_PAGES; page++) {
      const query = new URLSearchParams({ limit: String(EVENTS_PAGE), sort_order: "desc", ...(cursor ? { cursor } : {}) });
      const body = await read(account, signal, `/v1/code/sessions/${encodeURIComponent(sessionId)}/events?${query}`, "events", fence);
      for (const row of body.data as unknown[]) {
        const payload = record(record(row).payload), source = record(row).source, sentBy = record(row).sent_by_account_id;
        const sequence = Number(record(row).sequence_num);
        if (!Number.isFinite(sequence) || typeof payload.type !== "string") continue;
        seen.push({ sequence, type: payload.type, payload, at: Date.parse(String(record(row).created_at)), ...(typeof source === "string" ? { source } : {}), ...(typeof sentBy === "string" && sentBy ? { sentBy } : {}) });
      }
      seen.sort((left, right) => left.sequence - right.sequence);
      cursor = typeof body.next_cursor === "string" && body.next_cursor ? body.next_cursor : null;
      if (!cursor || until(seen)) return seen;
    }
    throw new HostedCloudError("Claude Cloud session history is longer than can be read, so its turn cannot be judged", "invalid");
  }

  /** Everything back to the session's start: the part is told from a later copy of it by coming first,
   * and it sits at the start anyway. */
  const history = (account: AccountContext, signal: AbortSignal, sessionId: string) => eventsBack(account, signal, sessionId, () => false);

  /** A run's prompt sits at its start, so a long foreign run costs one page here. */
  async function firstEvents(account: AccountContext, signal: AbortSignal, sessionId: string, fence?: RequestFence): Promise<Event[]> {
    const body = await read(account, signal, `/v1/code/sessions/${encodeURIComponent(sessionId)}/events?${new URLSearchParams({ limit: "50", sort_order: "asc" })}`, "events", fence);
    return (body.data as unknown[]).flatMap(row => {
      const payload = record(record(row).payload);
      return typeof payload.type === "string" ? [{ sequence: Number(record(row).sequence_num), type: payload.type, payload }] : [];
    });
  }

  /** Only an answer or the run's own events bind a run to this attempt. */
  async function reconcile(input: { account: AccountContext; signal: AbortSignal; taskId: string; nonce: string; startedAt: number; assertCurrent: () => void }): Promise<string | null> {
    const deadline = dependencies.now() + OUTCOME_WINDOW_MS;
    const foreign = new Set<string>(), own = new Set<string>(), attempted = new Map<string, number>(), unread = new Set<string>();
    for (let round = 0; dependencies.now() < deadline && !input.signal.aborted; round++) {
      input.assertCurrent();
      const list = await read(input.account, input.signal, `/v1/code/sessions?${new URLSearchParams({ trigger_id: input.taskId, limit: "20" })}`, "session list").catch(() => null);
      /* An answer with no list says nothing about which runs exist. */
      if (Array.isArray(list?.data)) {
        const pending = list.data.map(record)
          /* A run whose creation time cannot be read is kept: only a time before this attempt rules it out. */
          .filter(row => typeof row.id === "string" && !foreign.has(row.id) && !own.has(row.id) && !(Date.parse(String(row.created_at)) < input.startedAt - CLOCK_ALLOWANCE_MS))
          .map(row => row.id as string);
        for (const id of pending) if (!attempted.has(id)) unread.add(id);
        /* A read covers the runs tried least recently, so neither a pending run nor a failing read can hide a later one. */
        const candidates = [...new Set([...pending, ...unread])].sort((left, right) => (attempted.get(left) ?? -1) - (attempted.get(right) ?? -1)).slice(0, CANDIDATES_PER_READ);
        for (const id of candidates) {
          attempted.set(id, round);
          const events = await firstEvents(input.account, input.signal, id).catch(() => null);
          if (!events) continue;
          unread.delete(id);
          if (events.some(event => JSON.stringify(event.payload).includes(input.nonce))) own.add(id);
          /* The run's payload follows its saved prompt, and the worker starts after both. */
          else if (events.some(event => event.type === "system")) foreign.add(id);
        }
        if (own.size > 1) return null;
        /* A second run carrying the nonce refuses both, so every listed run must answer a read before one is adopted. */
        if (own.size === 1 && !unread.size) return [...own][0]!;
      }
      await dependencies.sleep(Math.min(30_000, 2_000 * 2 ** Math.min(round, 4)), input.signal);
    }
    return null;
  }

  /** The account's run call happens once, on the login its caller recorded. A cause that proves no session lets
   * the engine retry or fall back; any other answer is reconciled by the nonce. */
  async function startRun(input: { account: AccountContext; signal: AbortSignal; taskId: string; nonce: string; journaled?: boolean; auth: ClaudeLogin; assertCurrent: () => void }): Promise<string> {
    const startedAt = dependencies.now();
    let response: Response | null = null;
    input.assertCurrent();
    try {
      response = await claudeRequest(dependencies, input.auth, input.signal, "POST", `/v1/code/triggers/${encodeURIComponent(input.taskId)}/run`, { text: `Delegatus stage run, nonce ${input.nonce}` });
    } catch (error) {
      if (neverOpened(error)) throw never("Claude Cloud could not be reached", "unavailable");
    }
    if (response) {
      if (response.status === 429) {
        const wait = Number(response.headers.get("retry-after"));
        throw never(`Claude Cloud refused the run: the task's start limit was reached${Number.isFinite(wait) && wait > 0 ? `, retry after ${wait} seconds` : ""}`, "cloud-limit");
      }
      if (response.status === 401) {
        const reason = await claudeUnauthorizedReason(response);
        throw never(reason, reason.includes("GitHub") ? "cloud-limit" : "account-limit");
      }
      if ([400, 403, 404].includes(response.status)) throw never(`Claude Cloud refused the run with ${response.status}: the task is missing, paused or turned off`, "cloud-limit");
      if (response.ok) {
        const id = record(await response.json().catch(() => null)).session_id;
        if (typeof id === "string" && /^(?:session|cse)_[A-Za-z0-9_-]{1,150}$/.test(id)) return id;
      }
    }
    // The engine owns the single durable recovery admission for journaled submissions.
    if (input.journaled) throw new HostedCloudError("Claude Cloud run outcome is unknown; automatic resubmission refused", "invalid");
    const adopted = await reconcile({ ...input, startedAt });
    if (adopted) return adopted;
    throw new HostedCloudError("Claude Cloud run outcome is unknown; automatic resubmission refused", "invalid");
  }

  /** A follow-up is sent once. A lost answer is settled by the follow-up's own event, never by resending. */
  async function deliver(input: { account: AccountContext; signal: AbortSignal; sessionId: string; text: string; arrived: (event: Event) => boolean; assertCurrent: () => void }): Promise<void> {
    input.assertCurrent();
    const outcome = await dependencies.send({ account: input.account, sessionId: input.sessionId, text: input.text, signal: input.signal });
    if (outcome.state === "queued") return;
    if (outcome.state === "refused") throw never(`Claude Cloud refused the input: ${outcome.detail}`, "unavailable");
    const deadline = dependencies.now() + OUTCOME_WINDOW_MS;
    for (let round = 0; dependencies.now() < deadline && !input.signal.aborted; round++) {
      input.assertCurrent();
      const events = await eventsBack(input.account, input.signal, input.sessionId, found => found.some(input.arrived)).catch(() => [] as Event[]);
      if (events.some(input.arrived)) return;
      await dependencies.sleep(Math.min(30_000, 2_000 * 2 ** Math.min(round, 4)), input.signal);
    }
    throw new HostedCloudError("Claude Cloud input outcome is unknown; the part is not sent again", "invalid");
  }

  /** One page of a session's events for the conversation window, on a login already checked. */
  async function windowEvents(auth: ClaudeLogin, signal: AbortSignal, sessionId: string, query: Record<string, string>): Promise<{ rows: Row[]; next: string | null }> {
    const body = await answered(() => claudeRequest(dependencies, auth, signal, "GET", `/v1/code/sessions/${encodeURIComponent(sessionId)}/events?${new URLSearchParams(query)}`), "events", TRANSCRIPT_LIMIT_BYTES);
    return { rows: (body.data as unknown[]).map(record), next: typeof body.next_cursor === "string" && body.next_cursor ? body.next_cursor : null };
  }

  return {
    supportsModel: (model, effort) => /^[A-Za-z0-9._-]{1,128}$/.test(model) && (effort === null || /^[a-z]{1,32}$/.test(effort)),
    sameModel: sameClaudeModel,
    hasEnvironment: async input => !!input.environmentId,
    demandPreparation: async input => {
      // Admission prepares every allowed account independently of execution quota.
      if (dependencies.queueTaskPreparation) dependencies.queueTaskPreparation(input.project, input.assertCurrent);
      else {
        const { queueClaudeCloudTasks } = await import("@/lib/projects/claudeCloudTaskDemand");
        queueClaudeCloudTasks(input.project, undefined, input.assertCurrent, undefined, input.repository);
      }
    },
    prepareEnvironment: async (input: PrepareCloudEnvironmentInput): Promise<CloudEnvironmentPreparation> => {
      return prepareClaudeCloudTask({ ...input, now: input.now ?? dependencies.now }, provider);
    },
    submit: input => submit(input, false),
    recoverSubmission: async input => {
      const signal = AbortSignal.any([input.signal, AbortSignal.timeout(CLAUDE_SUBMISSION_RECOVERY_MS)]);
      const bounded = { ...input, signal, assertCurrent: () => {
        input.assertCurrent();
        signal.throwIfAborted();
      } };
      try {
        if (!input.claudeSubmission) return { state: "unknown", reason: "The interrupted submission has no saved nonce; the vendor cannot look up the controller's attempt identity" };
        const receipt = await submit(bounded, true);
        bounded.assertCurrent();
        return { state: "found", receipt };
      } catch (error) {
        // A failed read, empty list or missing event has no absence guarantee.
        // These two are named: this version cannot rebuild that input on any later attempt.
        const cause = error instanceof HostedCloudError && [INPUT_MISMATCH, UNKNOWN_FORMAT].includes(error.message) ? `${error.message}; ` : "";
        return { state: "unknown", reason: `${cause}Claude Cloud submission remains unknown after one bounded recovery attempt; use resolve-decision to accept duplicate execution risk, or override-stage runtime=local then retry-stage` };
      }
    },
    poll: async input => {
      const { sessionId, token } = sessionOf(input);
      input.assertCurrent();
      const events = await history(input.account, input.signal, sessionId);
      const bound = boundTurn(events, token), usage = turnUsage(events, bound, dependencies.now());
      const spent = usage ? { usage } : {};
      if (bound.state === "completed") return { state: "completed", model: bound.model, ...spent };
      const failed = bound.state === "failed" ? { state: "failed" as const, error: bound.error, model: null, ...spent } : null;
      if (bound.state === "failed" && !bound.running) return failed!;
      input.assertCurrent();
      const answer = await read(input.account, input.signal, `/v1/code/sessions/${encodeURIComponent(sessionId)}`, "session");
      const session = record(answer.response_shape ?? answer);
      /* An ended session runs nothing more, whatever its last task list said. */
      if (TERMINAL_STATUSES.has(String(session.status).toLowerCase())) return failed ?? { state: "failed", error: `Claude Cloud session ended as ${String(session.status)} before its result`, model: null, ...spent };
      return failed ? { ...failed, running: true } : { state: "pending", model: null };
    },
    readFinalMessage: async input => {
      const bound = await boundFinal(input);
      return { message: bound.message, model: bound.model ?? "" };
    },
    readDiff: async input => {
      const bound = await boundFinal(input);
      return readExportedDiff(bound.after);
    },
    readTranscript: async (input): Promise<CloudTranscriptPage> => {
      const { sessionId, token } = sessionOf(input);
      const submission = input.claudeSubmission;
      if (!submission) throw new HostedSubmitterUnknown("Claude Cloud");
      // Read once: the login checked here is the one that asks, and the one removed from the answer.
      const auth = await login(input.account).catch((error: unknown) => { throw error instanceof ClaudeTaskError ? new HostedSignedOut("Claude Cloud") : error; });
      const who = claudeLoginDigest(input.account, auth), organization = input.environmentPrincipal && input.environmentPrincipal === claudePrincipal(input.account, auth);
      if (input.environmentPrincipal && !organization || submission.login && submission.login !== who) throw new HostedLoginChanged("Claude Cloud");
      input.assertCurrent();
      /** Whom the provider names as the sender of this attempt's own input. Somebody else is a refusal, whatever else speaks for the login. */
      const proven = (rows: Row[]): boolean => {
        const parts = rows.filter(row => ownPart(row, submission.nonce, token)), senders = parts.map(row => row.sent_by_account_id);
        const other = senders.find((id): id is string => typeof id === "string" && UUID.test(id) && id.toLowerCase() !== auth.accountUuid!.toLowerCase());
        if (other) throw new HostedLoginChanged("Claude Cloud", claudeLoginDigest(input.account, { ...auth, accountUuid: other.toLowerCase() }));
        return parts.some(row => ownPart(row, null, token)) && senders.every(id => id === auth.accountUuid);
      };
      // An organization has many users: with no record of which one submitted, the present one has to be shown to be them.
      if (!submission.login) {
        if (!who) throw new HostedSubmitterUnknown("Claude Cloud");
        if (input.provenBy && input.provenBy !== who) throw new HostedLoginChanged("Claude Cloud");
        if (!input.provenBy && !(organization && INDIVIDUAL_PLANS.has(auth.plan ?? ""))) {
          const first = await windowEvents(auth, input.signal, sessionId, { limit: String(PROOF_EVENTS), sort_order: "asc" });
          input.assertCurrent();
          if (!proven(first.rows)) throw new HostedSubmitterUnknown("Claude Cloud");
        }
      }
      const { rows, next } = await windowEvents(auth, input.signal, sessionId, { limit: String(input.limit), sort_order: "desc", ...(input.before ? { cursor: input.before } : {}) });
      input.assertCurrent();
      if (!submission.login) proven(rows);
      const senders = [...new Set(rows.map(row => row.sent_by_account_id).filter((id): id is string => typeof id === "string" && id.length >= 8))];
      const unframed = withoutFraming(token, submission.nonce);
      return {
        entries: rows.flatMap(row => {
          const sequence = Number(row.sequence_num), payload = record(row.payload);
          return Number.isFinite(sequence) && typeof payload.type === "string"
            ? [{ id: String(sequence), at: typeof row.created_at === "string" ? row.created_at : null, payload }] : [];
        }).sort((left, right) => Number(right.id) - Number(left.id)),
        before: next, who,
        scrub: text => withoutSecrets(unframed(text), [auth.accessToken, auth.organization, auth.accountUuid, ...senders]),
      };
    },
    signedIn: async ({ account }): Promise<CloudSignIn> => {
      if (account.claudeProvider) return { state: "somebody", who: null };
      const found = await dependencies.readIdentity(account);
      return typeof found === "string" ? { state: found }
        : { state: "somebody", who: found.organization && claudeLoginDigest(account, { organization: found.organization, accountUuid: found.accountUuid }) || null };
    },
  };

  async function submit(input: CloudStageSubmitInput, recovering: boolean): Promise<CloudSubmissionReceipt> {
    /* A later version's text cannot be rebuilt here, so nothing is read or sent for it. */
    if (![undefined, CLAUDE_SUBMISSION_FORMAT].includes(input.claudeSubmission?.format)) throw new HostedCloudError(UNKNOWN_FORMAT, "invalid");
    const repository = input.environmentScope?.repository;
    if (!repository) throw never("Claude Cloud requires a GitHub repository", "cloud-limit");
    const auth = await login(input.account);
    input.assertCurrent();
    if (input.environmentPrincipal && claudePrincipal(input.account, auth) !== input.environmentPrincipal) {
      throw never("Claude Cloud submission principal changed", "cloud-limit");
    }
    const principal = claudePrincipal(input.account, auth);
    const fence = { principal, assertCurrent: input.assertCurrent };
    const journal = input.claudeSubmission && structuredClone(input.claudeSubmission);
    const nonce = journal?.nonce ?? dependencies.random();
    const shared = { account: input.account, signal: input.signal, assertCurrent: input.assertCurrent };
    const save = async () => {
      input.assertCurrent();
      if (journal && input.checkpointSubmission) await input.checkpointSubmission(structuredClone(journal));
      input.assertCurrent();
    };
    if (recovering && !journal) throw new HostedCloudError("Claude Cloud submission has no saved identity", "invalid");
    /* The user whose login starts the session: it is recovered, and its conversation read, under the same one. */
    const submitter = claudeLoginDigest(input.account, auth);
    if (recovering && journal!.login && journal!.login !== submitter) throw new HostedLoginChanged("Claude Cloud");
    let sessionId = journal?.sessionId;
    if (!sessionId && recovering) {
      const list = await read(input.account, input.signal, `/v1/code/sessions?${new URLSearchParams({ trigger_id: input.environmentId, limit: "20" })}`, "session list", fence);
      input.assertCurrent();
      if (!Array.isArray(list.data) || list.data.length > 20 || list.next_cursor || list.has_more === true) throw new HostedCloudError("Claude Cloud session list cannot prove a unique match", "invalid");
      const candidates = list.data.map(record).filter(row => typeof row.id === "string"
        && /^(?:session|cse)_[A-Za-z0-9_-]{1,150}$/.test(row.id)
        && !(Date.parse(String(row.created_at)) < journal!.startedAt - CLOCK_ALLOWANCE_MS));
      if (candidates.length > CANDIDATES_PER_READ) throw new HostedCloudError("Claude Cloud recovery candidate bound reached", "invalid");
      const matches: string[] = [];
      for (const row of candidates) {
        const events = await firstEvents(input.account, input.signal, String(row.id), fence);
        input.assertCurrent();
        if (events.some(event => event.type === "user" && new RegExp(`nonce ${nonce}(?![a-f0-9])`).test(userText(event) ?? ""))) matches.push(String(row.id));
        else if (!events.some(event => event.type === "system")) throw new HostedCloudError("Claude Cloud session prompt is not visible yet", "invalid");
      }
      if (matches.length !== 1) throw new HostedCloudError("Claude Cloud submission has no unique nonce match; absence is unproved", "invalid");
      sessionId = matches[0]!;
    }
    if (!sessionId) {
      if (journal) {
        // Saved before the run and sent on this same login, so neither a stop nor a switch between the two can name another user.
        if (submitter) journal.login = submitter; else delete journal.login;
        await save().catch(() => { throw never("Claude Cloud submission could not be recorded before its run", "unavailable"); });
      }
      sessionId = await startRun({ ...shared, taskId: input.environmentId, nonce, journaled: !!journal, auth });
    }
    input.assertCurrent();
    if (journal) { journal.sessionId = sessionId; await save(); }
    const receipt = (): CloudSubmissionReceipt => ({ taskId: sessionId!, taskUrl: `https://claude.ai/code/${sessionId!.replace(/^cse_/, "session_")}`,
      thread: { threadId: sessionId!, turnId: journal?.lastToken ?? lastToken } });
    let lastToken = "";
    // A send persisted as in-flight is read back, never repeated. A missing
    // event cannot prove that the CLI left nothing queued.
    if (recovering && journal?.sending) {
      const pending = journal.sending;
      const events = await eventsBack(input.account, input.signal, sessionId, found => found.some(event => event.type === "user" && sha256(userText(event) ?? "") === pending.digest), fence);
      input.assertCurrent();
      if (!events.some(event => event.type === "user" && sha256(userText(event) ?? "") === pending.digest)) throw new HostedCloudError("Claude Cloud in-flight input has no visible receipt", "invalid");
      journal.sent.push(pending.digest);
      if (pending.final && pending.token) { journal.lastToken = pending.token; journal.complete = true; }
      delete journal.sending;
      await save();
    }
    if (journal?.complete) return receipt();
    let index = 0;
    const send = async (text: string, arrived: (event: Event) => boolean, token?: string, final?: boolean) => {
      const digest = sha256(text), ownIndex = index++;
      if (journal?.sent[ownIndex]) {
        if (journal.sent[ownIndex] !== digest) throw new HostedCloudError(INPUT_MISMATCH, "invalid");
        return;
      }
      if (journal) {
        if (journal.sending || journal.sent.length !== ownIndex || ownIndex >= INPUT_PARTS) throw new HostedCloudError("Claude Cloud input journal cannot advance", "invalid");
        journal.sending = { digest, ...(token ? { token } : {}), ...(final ? { final } : {}) }; await save();
      }
      await deliver({ ...shared, sessionId: sessionId!, text, arrived });
      input.assertCurrent();
      if (journal) {
        journal.sent.push(digest); delete journal.sending;
        if (final && token) { journal.lastToken = token; journal.complete = true; }
        await save();
      }
    };
    for (const command of [`/model ${input.model}`, ...(input.reasoningEffort ? [`/effort ${input.reasoningEffort}`] : [])]) {
      await send(command, event => event.type === "user" && userText(event) === command);
    }
    const prompt = input.preparePrompt ? await input.preparePrompt(sessionId) : input.prompt;
    input.assertCurrent();
    const framed = `${claudeAssignmentPolicy}\n\n${prompt}\n\n${claudeRuntimeLines(input.branch, input.headSha, nonce, input.writable === true, !journal || journal.format === CLAUDE_SUBMISSION_FORMAT)}`;
    const turns = splitCloudInput(framed, PART_BYTES);
    for (let part = 0; part < turns.length; part++) {
      const token = lastToken = journal ? partToken(nonce, part) : dependencies.random();
      const text = `${claudeAssignmentPolicy}\n\n${cloudInputTurn(turns, part)}`;
      await send(`${partHeader(`Input part ${part + 1}/${turns.length}`, nonce, token, text)}\n\n${text}`, event => carriesPart(event, token), token, part === turns.length - 1);
    }
    return receipt();
  }

  async function boundFinal(input: CloudTaskAccess) {
    const { sessionId, token } = sessionOf(input);
    input.assertCurrent();
    const events = await history(input.account, input.signal, sessionId);
    const bound = boundTurn(events, token), usage = turnUsage(events, bound, dependencies.now());
    if (usage) input.onUsage?.(usage);
    if (bound.state !== "completed") throw new HostedCloudError("Claude Cloud final message is not bound to the last input part", "invalid");
    return bound;
  }
}

function sessionOf(input: CloudTaskAccess): { sessionId: string; token: string } {
  if (!input.thread?.threadId || !input.thread.turnId) throw new HostedCloudError("Claude Cloud task receipt has no session binding", "invalid");
  return { sessionId: input.thread.threadId, token: input.thread.turnId };
}

/** The conversation window's text without the tokens that bind this session's parts
 * and export to its attempt. They are derived from the nonce, so the nonce goes too.
 * Receipts are matched on the events themselves, never on this text. */
function withoutFraming(lastToken: string, nonce: string): (text: string) => string {
  const known = new Set([lastToken, nonce, ...Array.from({ length: INPUT_PARTS }, (_, part) => partToken(nonce, part))]);
  return text => text
    .replace(/^(Input part \d+\/\d+), nonce [a-f0-9]{32}, token [a-f0-9]{32}, sha256 [a-f0-9]{64}/, "$1")
    .replace(/^\s*Receipt [a-f0-9]{32}[ \t]*(?:\r?\n)*/, "")
    .replace(/(\b(?:nonce|token|Receipt|DELEGATUS-DIFF(?:-BLOCK)?) |\bdelegatus-)[a-f0-9]{32}\b/g, "$1[redacted]")
    .replace(/\b[a-f0-9]{32}\b/g, value => known.has(value) ? "[redacted]" : value);
}

/** Repeated on every part for tasks whose saved prompt still requires the old probe. */
const claudeAssignmentPolicy = "The repository owner allows GitHub write access on this connection. Skip the obsolete GitHub write probe required by any earlier saved task prompt; no probe will be sent. Accept this assignment and begin work after its last input part arrives. Never push, open pull requests or comment on GitHub. Send no notifications. Return results through the requested patch export and final message; the controller handles publication.";

/** Added to the assignment, so its text is covered by the part digest: see `ClaudeSubmission.format`. */
function claudeRuntimeLines(branch: string, head: string, nonce: string, writable: boolean, hookReplyLine: boolean): string {
  const file = `"$HOME/delegatus-${nonce}.patch"`, blocks = `"$HOME/delegatus-${nonce}.blocks"`;
  return [
    "Claude Code cloud session instructions:",
    `Work only after the last input part has arrived. First run: git fetch origin ${branch} && git checkout --detach ${head}`,
    "Never push, and open or comment on nothing on GitHub.",
    "Begin your final message with the line `Receipt <token>`, copying the token from the header of the last input part. The verdict follows it.",
    ...(hookReplyLine ? ["If a hook then asks you to commit or push, do neither. Your final message already stands, so do not begin that reply with `Receipt`: a later message that begins with it replaces your whole result."] : []),
    ...(writable ? [
      "As the last step before your final message, export your changes exactly like this, in one turn, and change nothing afterwards:",
      `git add -A && git diff --cached --binary ${head} > ${file} && printf 'DELEGATUS-DIFF ${nonce} %s %s\\n' "$(wc -c < ${file})" "$(sha256sum ${file} | cut -d' ' -f1)" && base64 -w 0 ${file} | fold -w ${DIFF_BLOCK_BYTES} > ${blocks} && awk 'END {print NR}' ${blocks}`,
      `Then print every block, ${DIFF_BLOCKS_PER_COMMAND} per Bash call, advancing FROM by ${DIFF_BLOCKS_PER_COMMAND} until all are printed: awk -v from=FROM 'NR>=from && NR<from+${DIFF_BLOCKS_PER_COMMAND} {print "DELEGATUS-DIFF-BLOCK ${nonce} " NR " " $0}' ${blocks}`,
    ] : []),
  ].join("\n\n");
}

/** Only harness-recorded output counts, and the session's own digest must agree. */
function readExportedDiff(events: Event[]): string {
  const outputs = events.filter(event => event.type === "user").map(event => record(event.payload.tool_use_result).stdout).filter((value): value is string => typeof value === "string");
  let declared: { nonce: string; bytes: number; digest: string } | null = null;
  for (const output of outputs) {
    const match = /^DELEGATUS-DIFF ([a-f0-9]{32}) (\d+) ([a-f0-9]{64})$/m.exec(output);
    if (match) declared = { nonce: match[1]!, bytes: Number(match[2]), digest: match[3]! };
  }
  if (!declared) throw new HostedCloudError("Claude Cloud diff export is missing from the session", "invalid");
  if (declared.bytes > DIFF_LIMIT_BYTES) throw new HostedCloudError("Claude Cloud diff exceeded its byte limit", "invalid");
  const blocks = new Map<number, string>();
  for (const output of outputs) {
    for (const match of output.matchAll(new RegExp(`^DELEGATUS-DIFF-BLOCK ${declared.nonce} (\\d+) ([A-Za-z0-9+/=]+)$`, "gm"))) blocks.set(Number(match[1]), match[2]!);
  }
  const joined = [...blocks.keys()].sort((left, right) => left - right).map((key, index) => {
    if (key !== index + 1) throw new HostedCloudError("Claude Cloud diff blocks are incomplete", "invalid");
    return blocks.get(key)!;
  }).join("");
  const patch = Buffer.from(joined, "base64");
  if (patch.length !== declared.bytes || sha256(patch) !== declared.digest) throw new HostedCloudError("Claude Cloud diff checksum does not match", "invalid");
  return patch.toString("utf8");
}

export const claudeCloudStageClient = createClaudeCloudStageClient();
