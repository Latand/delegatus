import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { accountManager } from "@/lib/accounts/manager";
import type { AccountContext } from "@/lib/accounts/contracts";
import { hardenedRedact } from "@/lib/view/compactText";
import { HostedCloudError, HostedLoginChanged, HostedRateLimit, HostedReplyTooLarge, HostedSubmitterUnknown, withoutCredentials } from "./cloudHostedErrors";
import { cloudEngine, cloudTurnRunning, isCloudRuntime, stageExecution, type CloudRuntime, type CloudStageAttempt, type CloudStageClient, type CloudTranscriptEntry, type CloudTranscriptPage } from "./cloudStage";
import { TRANSCRIPT_BACKOFF_MAX_MS, TRANSCRIPT_REFUSALS, type CloudTranscriptRefusalCode, type CloudTranscriptReply, type CloudTranscriptStep } from "./cloudTranscriptContract";
import { cleanStructuredText } from "./cloudStructuredText";
import type { Pipeline, PipelineStage, PipelineStageAttempt } from "./types";

/* A cloud stage's steps, read from its provider while somebody has the window
 * open, and turned into the records the feed already parses for a local
 * conversation. Nothing here is written: no transcript, no index, no pipeline
 * record. Every string is redacted before a line is built from it. */

type Row = Record<string, unknown>;
const record = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const text = (value: unknown): string => typeof value === "string" ? value : "";

/** Longer than any text observed: tool output is cut at 30,000 characters and an input part at 120,000 bytes. */
const TEXT_LIMIT = 200_000;
const READ_DEADLINE_MS = 30_000;
const PARALLEL_READS = 2;
/** Reads that may wait for one of those two; more are refused and asked for again. */
const WAITING_READS = 32;

/* ── Redaction ──────────────────────────────────────────────────────────── */

const SENSITIVE_KEY = /(?:api.?key|access.?token|refresh.?token|authorization|bearer|secret|pass(?:word|wd|phrase)|\bpwd\b|cookie|credential|private.?key|^(?:auth|pass|token)$|[_-]token$|Token$)/i;
/** An account or organization id, whoever's it is: the login's own are known by value, others only by their field. */
const IDENTITY_KEY = /(?:account|organi[sz]ation|(?:^|[_.-])org)[_.-]?(?:uu)?ids?$/i;
const IDENTITY_OWNER = /(?:account|organi[sz]ation|(?:^|[_.-])org)s?$/i;
const IDENTITY_ASSIGNMENT = /((?:account|organi[sz]ation|\borg)[_-]?(?:uu)?id["']?\s{0,8}[:=]\s{0,8}["']?)(?:\d{4,}|(?=[\w-]{0,200}\d)[\w-]{8,})/gi;
/** The names a command line gives a credential, whatever stands before them: `--password`, `--db-password`. */
const FLAG_NAME = "(?:[\\w-]{0,60}[-_])?(?:api[-_]?key|token|password|passwd|passphrase|secret|credentials?|private[-_]?key)";
const FLAG_ALONE = new RegExp(`^--?${FLAG_NAME}$`, "i");
const LOGIN_FLAG = /^(?:-u|--user|--proxy-user)$/;
/** One argument that names its value itself: `--password=…`, `API_KEY=…`. */
const NAMED_ARGUMENT = /^(-{0,2}([\w.-]{1,100})=)[\s\S]/;
/** A run nobody reads: an exported diff block, an embedded file. The credential patterns cost time quadratic in its length, so none is left for them. */
const ENCODED_RUN = /[A-Za-z0-9+/=_.-]{300,}/g;
/** How long one page may hold the event loop before other requests get a turn. */
const CONVERT_SLICE_MS = 20;
const URL_USERINFO = /(\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s/:@]{0,200}:)[^\s/@]{1,500}@/gi;
/** One word as a shell reads it: quoted, escaped and plain pieces together. A quote that never closes takes its line. */
const SHELL_WORD = String.raw`(?:"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|["'][^\r\n]*|\\[\s\S]|[^\s"'\\])+`;
const CREDENTIAL_FLAG = new RegExp(`(--?${FLAG_NAME}[ =]+)${SHELL_WORD}`, "gi");
const LOGIN_ARGUMENT = new RegExp(`((?:^|\\s)(?:-u|--user|--proxy-user)[ =]+["']?[^\\s:"']{1,200}:)${SHELL_WORD}`, "g");
/** A field and its plain value where the brackets around them are not in the text. */
const QUOTED_FIELD = /(["']([\w.$-]{1,100})["']\s{0,8}:\s{0,8})(?!["']?\[redacted\])("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|["']?[^\s,;}\]]+)/g;
/** A key block whose end was cut off is still a key. */
const OPEN_PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*$/;

export type Clean = (value: string) => string;
export function transcriptCleaner(scrub: (text: string) => string): Clean {
  const clean: Clean = value => {
    if (!value) return value;
    if (/^data:image\//i.test(value)) return "[image]";
    const fields = cleanStructuredText(value, { hides, clean: (item, key) => cleanValue(item, clean, key) });
    const plain = hardenedRedact(withoutCredentials(scrub(fields)
      .replace(ENCODED_RUN, run => `[${run.length} encoded characters]`)
      .replace(QUOTED_FIELD, (whole, field: string, name: string) => hides(name) ? `${field}[redacted]` : whole)
      .replace(URL_USERINFO, "$1[redacted]@")
      .replace(LOGIN_ARGUMENT, "$1[redacted]")
      .replace(CREDENTIAL_FLAG, "$1[redacted]"))
      .replace(IDENTITY_ASSIGNMENT, "$1[redacted]")).replace(OPEN_PRIVATE_KEY, "[redacted]");
    return plain.length > TEXT_LIMIT ? `${plain.slice(0, TEXT_LIMIT)}\n[…]` : plain;
  };
  return clean;
}

/** Parts that arrived apart are cleaned apart, so one that is cut off cannot change how the next is read. */
const cleanParts = (parts: string[], clean: Clean) => clean(parts.filter(Boolean).map(clean).join("\n"));

const hides = (name: string) => SENSITIVE_KEY.test(name) || IDENTITY_KEY.test(name);
const isPicture = (value: Row) => /image/i.test(text(value.type)) && ["data", "source", "url", "image_url", "imageUrl"].some(key => value[key] !== undefined);

/** Plain values only, every string and key cleaned, pictures replaced by a word.
 * What a sensitive or identity field holds goes whole, whatever its shape. */
function cleanValue(value: unknown, clean: Clean, key = "", depth = 0): unknown {
  if (value === null || value === "" || typeof value === "boolean") return value;
  if (hides(key)) return "[redacted]";
  if (typeof value === "string") return clean(value);
  if (typeof value === "number") return value;
  if (depth > 12) return "[…]";
  if (Array.isArray(value)) return value.map((item, index) => cleanArgument(item, value[index - 1]) ?? cleanValue(item, clean, key, depth + 1));
  if (typeof value !== "object") return undefined;
  const row = value as Row;
  if (isPicture(row)) return { type: "text", text: "[image]" };
  // A header or variable written as a pair says in one field what the other one is.
  const named = [row.name, row.key, row.header].some(name => typeof name === "string" && hides(name));
  const owner = IDENTITY_OWNER.test(key);
  return Object.fromEntries(Object.entries(row).map(([name, item]) => [clean(name),
    named && name === "value" || owner && /^(?:uu)?id$/i.test(name) ? "[redacted]" : cleanValue(item, clean, name, depth + 1)]));
}

/** An item of a list that is a command's arguments: where a value begins and ends is known here and nowhere later. Null when it holds no credential. */
function cleanArgument(item: unknown, previous: unknown): string | null {
  if (typeof previous === "string" && FLAG_ALONE.test(previous)) return "[redacted]";
  if (typeof item !== "string") return null;
  if (typeof previous === "string" && LOGIN_FLAG.test(previous) && item.includes(":")) return "[redacted]";
  const named = NAMED_ARGUMENT.exec(item);
  return named && hides(named[2]!) ? `${named[1]}[redacted]` : null;
}

/** The provider's own clock reading and nothing else its field may carry. */
function instant(value: string | null | undefined): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:?\d\d)$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/* ── Claude: session events to transcript records ───────────────────────── */

const claudeRow = (at: string | null, fields: Row) => JSON.stringify({ ...fields, ...(at ? { timestamp: at } : {}) });
/** `isMeta` is what a local transcript marks harness text with: a system row, never the operator's bubble. */
const claudeSystem = (at: string | null, id: string, value: string) => claudeRow(at, { type: "user", isMeta: true, uuid: id, message: { role: "user", content: value } });

function claudeResultContent(block: Row, result: unknown, clean: Clean): string {
  const content = block.content;
  const shown = typeof content === "string" ? content
    : Array.isArray(content) ? cleanParts(content.map(part => isPicture(record(part)) || record(part).type === "image" ? "[image]" : text(record(part).text)), clean) : "";
  if (shown) return typeof content === "string" ? clean(shown) : shown;
  if (typeof result === "string") return clean(result);
  const { stdout, stderr } = record(result);
  return cleanParts([text(stdout), text(stderr)], clean);
}

export function claudeTranscriptStep(entry: CloudTranscriptEntry, clean: Clean): CloudTranscriptStep {
  const { payload, at } = entry, id = entry.id, message = record(payload.message);
  const step = (lines: string[], kind: CloudTranscriptStep["kind"] = "step"): CloudTranscriptStep => ({ id, kind, lines });
  // A subagent's own steps belong to another conversation; its call and result stay.
  if (typeof payload.parent_tool_use_id === "string" && payload.parent_tool_use_id) return step([]);
  if (payload.type === "user") {
    const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : Array.isArray(message.content) ? message.content.map(record) : [];
    const results = content.filter(block => block.type === "tool_result");
    const words = cleanParts(content.filter(block => block.type === "text").map(block => text(block.text)), clean);
    const lines = results.length ? [claudeRow(at, { type: "user", uuid: `event-${id}`, message: { role: "user", content: results.map(block => ({
      type: "tool_result", tool_use_id: clean(text(block.tool_use_id)), is_error: block.is_error === true,
      content: claudeResultContent(block, results.length === 1 ? payload.tool_use_result : undefined, clean) })) } })] : [];
    if (words) lines.push(claudeSystem(at, `event-${id}`, words));
    return step(lines, results.length ? "step" : "input");
  }
  if (payload.type === "assistant") {
    const blocks = (Array.isArray(message.content) ? message.content.map(record) : []).flatMap((block): Row[] =>
      block.type === "text" ? [clean(text(block.text))].flatMap(words => words ? [{ type: "text", text: words }] : [])
        : block.type === "thinking" ? text(block.thinking).trim() ? [{ type: "thinking", thinking: clean(text(block.thinking)) }] : []
          : block.type === "tool_use" ? [{ type: "tool_use", id: clean(text(block.id)), name: clean(text(block.name)), input: cleanValue(block.input ?? {}, clean) }] : []);
    if (!blocks.length) return step([]);
    return step([claudeRow(at, { type: "assistant", uuid: `event-${id}`, message: { role: "assistant", content: blocks,
      ...(typeof message.id === "string" ? { id: clean(message.id) } : {}), ...(typeof message.model === "string" ? { model: clean(message.model) } : {}) } })]);
  }
  if (payload.type === "system" && payload.subtype === "compact_boundary") {
    const meta = record(payload.compact_metadata ?? payload.compactMetadata), before = meta.pre_tokens ?? meta.preTokens;
    return step([claudeRow(at, { type: "system", subtype: "compact_boundary", compactMetadata: {
      ...(typeof meta.trigger === "string" ? { trigger: clean(meta.trigger) } : {}), ...(typeof before === "number" ? { preTokens: before } : {}) } })]);
  }
  if (payload.type === "result" && (payload.is_error === true || payload.subtype !== undefined && payload.subtype !== "success")) {
    return step([claudeSystem(at, `event-${id}`, clean([text(payload.subtype), text(payload.result)].filter(Boolean).join(": ") || "error"))]);
  }
  return step([]);
}

/* ── Codex: thread items to rollout records ─────────────────────────────── */

const milliseconds = (value: string | null | undefined) => value ? Date.parse(value) : undefined;

export function codexTranscriptStep(entry: CloudTranscriptEntry, clean: Clean): CloudTranscriptStep {
  const { at, endedAt, payload: item } = entry, id = clean(entry.id), kind = text(item.type).replace(/[_-]/g, "").toLowerCase();
  const line = (type: string, payload: Row) => JSON.stringify({ ...(at ? { timestamp: at } : {}), type, payload });
  const open = /^in_?progress$/i.test(text(item.status));
  const lifecycle = (value: Row): CloudTranscriptStep => ({ id, kind: "step", ...(open ? { open } : {}), lines: [line("event_msg", { type: "item_completed", item: { ...value, id },
    ...(at ? { started_at_ms: milliseconds(at) } : {}), ...(endedAt ? { completed_at_ms: milliseconds(endedAt) } : {}) })] });
  if (kind === "usermessage") {
    const words = cleanParts((Array.isArray(item.content) ? item.content.map(record) : []).map(part => text(part.text) || (/image/i.test(text(part.type)) ? "[image]" : "")), clean);
    return { id, kind: "input", lines: words ? [line("response_item", { type: "message", role: "system", content: [{ type: "input_text", text: words }] })] : [] };
  }
  if (kind === "commandexecution") {
    // Cleaned as arguments while their boundaries are known, then once more as the line they are drawn as.
    const argv = Array.isArray(item.command) ? item.command.map(text) : null;
    const script = argv?.length === 3 && /(?:^|\/)(?:ba|z|da)?sh$/.test(argv[0]!) && /^-[a-z]*c$/.test(argv[1]!) ? argv[2]! : null;
    const command = argv && script === null ? (cleanValue(argv, clean) as string[]).join(" ") : script ?? text(item.command);
    return lifecycle({ ...cleanValue(item, clean) as Row, command: clean(command) });
  }
  // Both name a file of the cloud machine; the feed would look for it on this one.
  if (kind === "imageview" || kind === "imagegeneration") {
    const words = text(item.path) || text(item.revisedPrompt);
    return lifecycle({ type: "dynamicToolCall", tool: kind === "imageview" ? "imageView" : "imageGeneration", status: clean(text(item.status) || "completed"),
      arguments: words ? { [kind === "imageview" ? "path" : "prompt"]: clean(words) } : {}, contentItems: [{ type: "inputText", text: "[image]" }] });
  }
  return lifecycle(cleanValue(item, clean) as Row);
}

export async function transcriptSteps(runtime: CloudRuntime, page: CloudTranscriptPage): Promise<CloudTranscriptStep[]> {
  const clean = transcriptCleaner(page.scrub), convert = runtime === "claude-cloud" ? claudeTranscriptStep : codexTranscriptStep;
  const steps: CloudTranscriptStep[] = [];
  let since = performance.now();
  for (const entry of page.entries) {
    steps.push(convert({ ...entry, at: instant(entry.at), endedAt: instant(entry.endedAt) }, clean));
    if (performance.now() - since > CONVERT_SLICE_MS) { await new Promise(resolve => setImmediate(resolve)); since = performance.now(); }
  }
  return steps.reverse();
}

/* ── Continuations ──────────────────────────────────────────────────────── */

/** A provider's continuation is its own text: nobody here knows what it encodes,
 * and the browser sends it back in an address. It leaves sealed, for its task
 * only. The key lives as long as the process, so a restart ends the pages a
 * window held; the window says so and is opened again. */
export type TranscriptPositions = { seal: (value: string, task: string) => string; open: (sealed: string, task: string) => string | null };
const POSITION_LIMIT = 4_096;
export function sealedPositions(key = randomBytes(32)): TranscriptPositions {
  return {
    seal: (value, task) => {
      if (value.length > POSITION_LIMIT) throw new HostedCloudError("Cloud transcript continuation is too long", "invalid");
      const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 }).setAAD(Buffer.from(task));
      const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
    },
    open: (sealed, task) => {
      try {
        const bytes = Buffer.from(sealed, "base64url");
        const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(task)).setAuthTag(bytes.subarray(12, 28));
        return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8");
      } catch { return null; }
    },
  };
}

/* ── The read ───────────────────────────────────────────────────────────── */

export class CloudTranscriptRefusal extends Error {
  constructor(readonly code: CloudTranscriptRefusalCode, readonly retryAfterMs?: number) { super(TRANSCRIPT_REFUSALS[code].error); }
}

export type CloudTranscriptRequest = { pipelineId: string; stageId: string; attempt: number; before: string | null; limit: number; signal: AbortSignal };
export type CloudTranscriptPorts = {
  pipeline: (id: string) => Pipeline | null | Promise<Pipeline | null>;
  client: (runtime: CloudRuntime) => CloudStageClient | Promise<CloudStageClient>;
  account: (pipeline: Pipeline, runtime: CloudRuntime, attempt: PipelineStageAttempt, cloud: CloudStageAttempt) => AccountContext | null;
  now: () => number;
  positions: TranscriptPositions;
};

/** The subscription that submitted the task, while this project may still use it. */
function submittingAccount(pipeline: Pipeline, runtime: CloudRuntime, attempt: PipelineStageAttempt, cloud: CloudStageAttempt): AccountContext | null {
  const requestedId = cloud.accountId ?? attempt.accountId;
  if (!requestedId) return null;
  const resolution = accountManager.resolveProjectSpawn(cloudEngine(runtime), { project: pipeline.project, requestedId, model: attempt.effectiveRole.model, requireCapacity: false });
  return resolution.kind === "available" && resolution.account.accountId === requestedId ? resolution.account : null;
}

const productionPorts: Omit<CloudTranscriptPorts, "positions"> = {
  pipeline: async id => (await import("./store")).findPipelineRecord(id),
  client: async runtime => runtime === "claude-cloud" ? (await import("./cloudClaudeClient")).claudeCloudStageClient : (await import("./cloudHostedClient")).hostedCloudStageClient,
  account: submittingAccount,
  now: () => Date.now(),
};

function findAttempt(pipeline: Pipeline | null, stageId: string, n: number): { stage: PipelineStage; attempt: PipelineStageAttempt; cloud: CloudStageAttempt; runtime: CloudRuntime } {
  const stage = pipeline?.stages.find(candidate => candidate.id === stageId);
  const attempt = pipeline?.runs.find(run => run.stageId === stageId)?.attempts.find(candidate => candidate.n === n);
  const cloud = attempt?.cloud;
  if (!stage || !attempt || !cloud?.taskId || !cloud.thread || stageExecution(stage, attempt).executionRuntime !== "cloud") throw new CloudTranscriptRefusal("not_found");
  const declared = attempt.definition?.runtime ?? stage.runtime;
  return { stage, attempt, cloud, runtime: isCloudRuntime(declared) ? declared : "codex-cloud" };
}

type SharedRead = { result: Promise<Omit<CloudTranscriptReply, "live">>; abort: AbortController; readers: number };

/** One reader per process: its two slots and its 429 waits belong to the accounts, whoever has a window open. */
export function createCloudTranscriptReader(overrides: Partial<CloudTranscriptPorts> = {}) {
  const ports: CloudTranscriptPorts = { positions: sealedPositions(), ...productionPorts, ...overrides };
  const shared = new Map<string, SharedRead>();
  /** Account to the time its 429 allows the next read. Entries leave when they expire. */
  const resting = new Map<string, number>();
  const waiting: (() => void)[] = [];
  let active = 0;

  const rest = (account: string) => {
    for (const [key, until] of resting) if (until <= ports.now()) resting.delete(key);
    const until = resting.get(account);
    if (until !== undefined) throw new CloudTranscriptRefusal("rate_limited", until - ports.now());
  };
  async function slot<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    if (active >= PARALLEL_READS) {
      if (waiting.length >= WAITING_READS) throw new CloudTranscriptRefusal("unavailable");
      await new Promise<void>((resolve, reject) => {
        const go = () => { signal.removeEventListener("abort", stop); resolve(); };
        const stop = () => { const at = waiting.indexOf(go); if (at >= 0) waiting.splice(at, 1); reject(new CloudTranscriptRefusal("unavailable")); };
        waiting.push(go);
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) stop();
      });
    } else active++;
    // A finished read hands its slot straight to the next one waiting.
    try { return await run(); } finally { const next = waiting.shift(); if (next) next(); else active--; }
  }

  async function fetchPage(request: CloudTranscriptRequest, account: AccountContext, runtime: CloudRuntime, cloud: CloudStageAttempt, assertCurrent: () => void, signal: AbortSignal): Promise<CloudTranscriptPage> {
    const client = await ports.client(runtime);
    if (!client.readTranscript) throw new CloudTranscriptRefusal("not_found");
    const key = `${account.engine}:${account.accountId}`;
    return slot(signal, async () => {
      for (let limit = request.limit; ; limit = Math.max(1, Math.floor(limit / 4))) {
        rest(key);
        try {
          return await client.readTranscript!({ taskId: cloud.taskId!, thread: structuredClone(cloud.thread!), environmentId: cloud.environmentId, branch: cloud.branch, headSha: cloud.headSha,
            ...(cloud.environmentPrincipal ? { environmentPrincipal: cloud.environmentPrincipal } : {}),
            ...(cloud.claudeSubmission ? { claudeSubmission: { nonce: cloud.claudeSubmission.nonce, login: cloud.claudeSubmission.login } } : {}), account, assertCurrent,
            signal: AbortSignal.any([signal, AbortSignal.timeout(READ_DEADLINE_MS)]), before: request.before, limit });
        } catch (error) {
          if (error instanceof HostedRateLimit) {
            // Two reads may be refused at once; the later of their deadlines holds for both.
            const now = ports.now(), until = Math.max(resting.get(key) ?? 0, now + (error.retryAfterMs ?? TRANSCRIPT_BACKOFF_MAX_MS));
            resting.set(key, until);
            throw new CloudTranscriptRefusal("rate_limited", until - now);
          }
          if (error instanceof HostedLoginChanged) throw new CloudTranscriptRefusal("login_changed");
          if (error instanceof HostedSubmitterUnknown) throw new CloudTranscriptRefusal("submitter_unknown");
          // Embedded pictures can push a page past the byte limit; fewer steps then fit.
          if (error instanceof HostedReplyTooLarge && limit > 1 && !signal.aborted) continue;
          throw error;
        }
      }
    });
  }

  return async function readCloudTranscript(asked: CloudTranscriptRequest): Promise<CloudTranscriptReply> {
    const pipeline = await ports.pipeline(asked.pipelineId);
    const { attempt, cloud, runtime } = findAttempt(pipeline, asked.stageId, asked.attempt);
    const before = asked.before === null ? null : ports.positions.open(asked.before, cloud.taskId!);
    if (asked.before !== null && before === null) throw new CloudTranscriptRefusal("position_lost");
    const request = { ...asked, before };
    // Judged before the read: a turn that had ended by now has no step this page can miss.
    const live = cloudTurnRunning(pipeline!, attempt);
    const account = ports.account(pipeline!, runtime, attempt, cloud);
    if (!account) throw new CloudTranscriptRefusal("account_unavailable");
    const assertCurrent = () => {
      const current = ports.account(pipeline!, runtime, attempt, cloud);
      if (current?.accountId !== account.accountId || current.home !== account.home) throw new CloudTranscriptRefusal("account_unavailable");
    };
    // The last read of an ended stage never joins one that started while it ran: that page can miss the end.
    const key = JSON.stringify([pipeline!.id, request.stageId, attempt.n, cloud.taskId, request.before, request.limit, live]);
    let read = shared.get(key);
    if (!read) {
      const abort = new AbortController();
      const started: SharedRead = { abort, readers: 0, result: fetchPage(request, account, runtime, cloud, assertCurrent, abort.signal)
        .then(async page => ({ steps: await transcriptSteps(runtime, page), before: page.before === null || page.before === request.before ? null : ports.positions.seal(page.before, cloud.taskId!) }))
        .finally(() => { if (shared.get(key) === started) shared.delete(key); }) };
      started.result.catch(() => { /* Every reader below handles it; none may be left. */ });
      shared.set(key, read = started);
    }
    const joined = read;
    joined.readers++;
    // The provider read stops when the last window that asked for it is gone.
    const leave = () => { if (--joined.readers === 0) { joined.abort.abort(); if (shared.get(key) === joined) shared.delete(key); } };
    request.signal.addEventListener("abort", leave, { once: true });
    if (request.signal.aborted) leave();
    try {
      return { ...await joined.result, live };
    } catch (error) {
      throw error instanceof CloudTranscriptRefusal ? error : new CloudTranscriptRefusal("unavailable");
    } finally { request.signal.removeEventListener("abort", leave); }
  };
}

export const readCloudTranscript = createCloudTranscriptReader();
