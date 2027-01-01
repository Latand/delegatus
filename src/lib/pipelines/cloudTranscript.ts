import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { claudeAccountListed, claudeHomeLeftBy, listClaudeAccountsAsync } from "@/lib/accounts/claude";
import { codexAccountListed, codexHomeLeftBy, listCodexAccounts } from "@/lib/accounts/codex";
import { accountManager } from "@/lib/accounts/manager";
import { accountProjectBindings, allowedAccountIdsForProject } from "@/lib/accounts/projectBindings";
import { installationKey } from "@/lib/agent/operatorSession";
import { statePath } from "@/lib/configDir";
import type { AccountContext } from "@/lib/accounts/contracts";
import { hardenedRedact } from "@/lib/view/compactText";
import { HostedCloudError, HostedLoginChanged, HostedRateLimit, HostedReplyTooLarge, HostedSessionGone, HostedSubmitterUnknown, withoutCredentials } from "./cloudHostedErrors";
import { cloudEngine, cloudTurnRunning, isCloudRuntime, stageExecution, type CloudRuntime, type CloudStageAttempt, type CloudStageClient, type CloudTranscriptEntry, type CloudTranscriptPage } from "./cloudStage";
import { TRANSCRIPT_BACKOFF_MAX_MS, TRANSCRIPT_REFUSALS, type CloudTranscriptRefusalCode, type CloudTranscriptReply, type CloudTranscriptStep } from "./cloudTranscriptContract";
import { cloudTranscriptStore, createCloudTranscriptStore, keptStep, keptStretch, type CloudAttemptKey, type CloudKeepOutcome, type CloudTranscriptStore, type KeptConversation, type KeptStep } from "./cloudTranscriptStore";
import { cleanStructuredText } from "./cloudStructuredText";
import type { Pipeline, PipelineStage, PipelineStageAttempt } from "./types";

/* A cloud stage's steps, read from its provider and turned into the records the
 * feed already parses for a local conversation. Every string is redacted before
 * a line is built from it, and those lines are what `cloudTranscriptStore.ts`
 * keeps on this machine: no search index, no Activity, no pipeline record. */

type Row = Record<string, unknown>;
const record = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const text = (value: unknown): string => typeof value === "string" ? value : "";

/** Longer than any text observed: tool output is cut at 30,000 characters and an input part at 120,000 bytes. */
const TEXT_LIMIT = 200_000;
const READ_DEADLINE_MS = 30_000;
const PARALLEL_READS = 2;
/** Reads that may wait for one of those two; more are refused and asked for again. */
const WAITING_READS = 32;
/** The way back walked again after a refused position: as large and as long as the collector's. */
const WALK_STEPS = 500, WALK_READS = 40;
/** How long the provider may take before what is kept of a finished stage is shown instead: on opening, where the window asks again at once, and further back. */
const OPENING_WAIT_MS = 3_000, OLDER_WAIT_MS = 10_000;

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

/** A place in a conversation: the step a page further back ends at, and the
 * provider's own continuation from there. That continuation is its own text:
 * nobody here knows what it encodes, and the browser sends it back in an address.
 * It leaves sealed, and is written sealed, for its task only. */
export type TranscriptPositions = { seal: (value: string, task: string) => string; open: (sealed: string, task: string) => string | null };
const CURSOR_LIMIT = 4_096;
export function sealedPositions(key: Buffer | (() => Buffer) = randomBytes(32)): TranscriptPositions {
  const secret = typeof key === "function" ? key : () => key;
  return {
    seal: (value, task) => {
      const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", secret(), iv, { authTagLength: 16 }).setAAD(Buffer.from(task));
      const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
    },
    open: (sealed, task) => {
      try {
        const bytes = Buffer.from(sealed, "base64url");
        const cipher = createDecipheriv("aes-256-gcm", secret(), bytes.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(task)).setAuthTag(bytes.subarray(12, 28));
        return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8");
      } catch { return null; }
    },
  };
}

/** The installation's own key, so a position outlives a restart and an update.
 * Without its file, positions last as long as the process, as they once did. */
function installationPositions(): TranscriptPositions {
  let known: { file: string; key: Buffer } | null = null;
  return sealedPositions(() => {
    const file = statePath("operator-session-key");
    if (known?.file === file) return known.key;
    let key: Buffer;
    try { key = installationKey("cloud-transcript-position:v1"); }
    catch (error) { console.error("[cloud conversations] positions will not outlive this process:", (error as NodeJS.ErrnoException).code ?? "key unavailable"); key = randomBytes(32); }
    known = { file, key };
    return key;
  });
}

export type TranscriptPosition = { step: string | null; cursor: string | null };
type Position = TranscriptPosition;

/* ── The read ───────────────────────────────────────────────────────────── */

export class CloudTranscriptRefusal extends Error {
  constructor(readonly code: CloudTranscriptRefusalCode, readonly retryAfterMs?: number,
    /** The provider answered, and did not take the position it was asked from. */
    readonly position?: true) { super(TRANSCRIPT_REFUSALS[code].error); }
}

export type CloudTranscriptRequest = { pipelineId: string; stageId: string; attempt: number; before: string | null; limit: number; signal: AbortSignal;
  /** The conversation is being opened: what this machine keeps is answered at once, however old. */
  first?: boolean };
/** Whether the account may be read for this project at all, asked before kept steps are shown. */
export type AccountStanding = { kind: "forbidden" } | { kind: "removed";
  /** Its home is still on this machine, so somebody may be signed in there. */
  account?: AccountContext } | { kind: "present"; account: AccountContext };
type AccountQuestion<T> = (pipeline: Pipeline, runtime: CloudRuntime, attempt: PipelineStageAttempt, cloud: CloudStageAttempt) => T;
export type CloudTranscriptPorts = {
  pipeline: (id: string) => Pipeline | null | Promise<Pipeline | null>;
  client: (runtime: CloudRuntime) => CloudStageClient | Promise<CloudStageClient>;
  account: AccountQuestion<AccountContext | null>;
  standing: AccountQuestion<AccountStanding | Promise<AccountStanding>>;
  now: () => number;
  positions: TranscriptPositions;
  store: CloudTranscriptStore;
};

/** The subscription that submitted the task, while this project may still use it. */
function submittingAccount(pipeline: Pipeline, runtime: CloudRuntime, attempt: PipelineStageAttempt, cloud: CloudStageAttempt): AccountContext | null {
  const requestedId = cloud.accountId ?? attempt.accountId;
  if (!requestedId) return null;
  // A signed-out or removed account has no context to spawn with; that is an answer here, not a failure.
  try {
    const resolution = accountManager.resolveProjectSpawn(cloudEngine(runtime), { project: pipeline.project, requestedId, model: attempt.effectiveRole.model, requireCapacity: false });
    return resolution.kind === "available" && resolution.account.accountId === requestedId ? resolution.account : null;
  } catch { return null; }
}

/** The same project rule without the sign-in: kept steps are shown while the account rests, is hidden or is signed out. */
async function accountStanding(pipeline: Pipeline, runtime: CloudRuntime, attempt: PipelineStageAttempt, cloud: CloudStageAttempt): Promise<AccountStanding> {
  const id = cloud.accountId ?? attempt.accountId, engine = cloudEngine(runtime);
  if (!id) return { kind: "forbidden" };
  // The project's rule holds for an account Delegatus no longer lists as well.
  const allowed = allowedAccountIdsForProject(pipeline.project, engine, accountProjectBindings());
  if (allowed !== null && !allowed.includes(id)) return { kind: "forbidden" };
  if (!(engine === "claude" ? claudeAccountListed(id) : codexAccountListed(id))) {
    // Hiding the main account leaves its home and its sign-in as they were.
    const left = engine === "claude" ? claudeHomeLeftBy(id) : codexHomeLeftBy(id);
    return { kind: "removed", ...(left ? { account: { engine, accountId: id, ...left, env: { NODE_ENV: process.env.NODE_ENV } } } : {}) };
  }
  if (engine === "claude") {
    const found = (await listClaudeAccountsAsync(new Set([id])))[0];
    return found ? { kind: "present", account: { engine, accountId: id, kind: found.kind, home: found.home, transcriptRoot: found.projectsDir, env: { NODE_ENV: process.env.NODE_ENV }, ...(found.provider ? { claudeProvider: found.provider } : {}) } } : { kind: "removed" };
  }
  const found = listCodexAccounts(new Set([id]))[0];
  return found ? { kind: "present", account: { engine, accountId: id, kind: found.kind, home: found.home, transcriptRoot: found.sessionsDir, env: { NODE_ENV: process.env.NODE_ENV } } } : { kind: "removed" };
}

const productionPorts: Omit<CloudTranscriptPorts, "positions" | "store" | "standing"> = {
  pipeline: async id => (await import("./store")).findPipelineRecord(id),
  client: async runtime => runtime === "claude-cloud" ? (await import("./cloudClaudeClient")).claudeCloudStageClient : (await import("./cloudHostedClient")).hostedCloudStageClient,
  account: submittingAccount,
  now: () => Date.now(),
};

type FoundAttempt = { stage: PipelineStage; attempt: PipelineStageAttempt; cloud: CloudStageAttempt; runtime: CloudRuntime };
export function cloudAttemptOf(pipeline: Pipeline | null, stageId: string, n: number): FoundAttempt | null {
  const stage = pipeline?.stages.find(candidate => candidate.id === stageId);
  const attempt = pipeline?.runs.find(run => run.stageId === stageId)?.attempts.find(candidate => candidate.n === n);
  const cloud = attempt?.cloud;
  if (!stage || !attempt || !cloud?.taskId || !cloud.thread || stageExecution(stage, attempt).executionRuntime !== "cloud") return null;
  const declared = attempt.definition?.runtime ?? stage.runtime;
  return { stage, attempt, cloud, runtime: isCloudRuntime(declared) ? declared : "codex-cloud" };
}
export const cloudAttemptKey = (pipeline: Pipeline, { stage, attempt, cloud }: Pick<FoundAttempt, "stage" | "attempt" | "cloud">): CloudAttemptKey =>
  ({ pipeline: pipeline.id, stage: stage.id, attempt: attempt.n, task: cloud.taskId!, thread: cloud.thread!.threadId, turn: cloud.thread!.turnId });

/** `start`: the provider said nothing stands before this page. */
type ReadPage = { steps: CloudTranscriptStep[]; position: Position | null; start: boolean; kept: CloudKeepOutcome };
type SharedRead = { result: Promise<ReadPage>; abort: AbortController; readers: number };
/** What belongs to the accounts, whoever reads: the slots, the 429 waits, and which reads windows are waiting for. */
type Shared = { shared: Map<string, SharedRead>; resting: Map<string, number>; waiting: (() => void)[]; active: number; windows: number };
const freshShared = (): Shared => ({ shared: new Map(), resting: new Map(), waiting: [], active: 0, windows: 0 });

/** One reader per process: its two slots and its 429 waits belong to the accounts, whoever has a window open. */
export function createCloudTranscriptAccess(overrides: Partial<CloudTranscriptPorts> = {}, common: Shared = freshShared()) {
  const { account: accountOf } = overrides;
  const ports: CloudTranscriptPorts = { positions: sealedPositions(), store: overrides.store ?? createCloudTranscriptStore(), standing: accountOf
    ? (...asked) => { const account = accountOf(...asked); return account ? { kind: "present", account } : { kind: "forbidden" }; } : accountStanding, ...productionPorts, ...overrides };
  const { shared, resting, waiting } = common;

  const rest = (account: string) => {
    for (const [key, until] of resting) if (until <= ports.now()) resting.delete(key);
    const until = resting.get(account);
    if (until !== undefined) throw new CloudTranscriptRefusal("rate_limited", until - ports.now());
  };
  async function slot<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    if (common.active >= PARALLEL_READS) {
      if (waiting.length >= WAITING_READS) throw new CloudTranscriptRefusal("unavailable");
      await new Promise<void>((resolve, reject) => {
        const go = () => { signal.removeEventListener("abort", stop); resolve(); };
        const stop = () => { const at = waiting.indexOf(go); if (at >= 0) waiting.splice(at, 1); reject(new CloudTranscriptRefusal("unavailable")); };
        waiting.push(go);
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) stop();
      });
    } else common.active++;
    // A finished read hands its slot straight to the next one waiting.
    try { return await run(); } finally { const next = waiting.shift(); if (next) next(); else common.active--; }
  }

  type Asked = FoundAttempt & { pipeline: Pipeline; key: CloudAttemptKey; live: boolean };

  /** One page from the provider, kept before it is answered. `end`: nothing newer than the page is known to exist. */
  async function fetchPage(asked: Asked, position: Position | null, end: boolean, wanted: number, signal: AbortSignal): Promise<ReadPage> {
    const { pipeline, runtime, attempt, cloud, key } = asked;
    const account = ports.account(pipeline, runtime, attempt, cloud);
    if (!account) throw new CloudTranscriptRefusal("account_unavailable");
    const assertCurrent = () => {
      const current = ports.account(pipeline, runtime, attempt, cloud);
      if (current?.accountId !== account.accountId || current.home !== account.home) throw new CloudTranscriptRefusal("account_unavailable");
    };
    const client = await ports.client(runtime);
    if (!client.readTranscript) throw new CloudTranscriptRefusal("not_found");
    const owner = `${account.engine}:${account.accountId}`, before = position?.cursor ?? null;
    const provenBy = runtime === "claude-cloud" && !cloud.claudeSubmission?.login ? (await ports.store.load(key))?.who : undefined;
    const [page, turn] = await slot(signal, async (): Promise<[CloudTranscriptPage, number]> => {
      for (let limit = wanted; ; limit = Math.max(1, Math.floor(limit / 4))) {
        rest(owner);
        const turn = ports.store.begin();
        try {
          return [await client.readTranscript!({ taskId: cloud.taskId!, thread: structuredClone(cloud.thread!), environmentId: cloud.environmentId, branch: cloud.branch, headSha: cloud.headSha,
            ...(cloud.environmentPrincipal ? { environmentPrincipal: cloud.environmentPrincipal } : {}), ...(provenBy ? { provenBy } : {}),
            ...(cloud.claudeSubmission ? { claudeSubmission: { nonce: cloud.claudeSubmission.nonce, login: cloud.claudeSubmission.login } } : {}), account, assertCurrent,
            signal: AbortSignal.any([signal, AbortSignal.timeout(READ_DEADLINE_MS)]), before, limit }), turn];
        } catch (error) {
          if (error instanceof HostedRateLimit) {
            // Two reads may be refused at once; the later of their deadlines holds for both.
            const now = ports.now(), until = Math.max(resting.get(owner) ?? 0, now + (error.retryAfterMs ?? TRANSCRIPT_BACKOFF_MAX_MS));
            resting.set(owner, until);
            throw new CloudTranscriptRefusal("rate_limited", until - now);
          }
          if (error instanceof HostedLoginChanged) {
            // The provider named somebody else as this attempt's sender: what was kept under the present sign-in is not theirs to see.
            if (error.sender) await ports.store.claim(key, error.sender);
            throw new CloudTranscriptRefusal("login_changed");
          }
          if (error instanceof HostedSubmitterUnknown) throw new CloudTranscriptRefusal("submitter_unknown");
          // A session that still runs is there, whatever one answer says.
          if (error instanceof HostedSessionGone && !asked.live) throw new CloudTranscriptRefusal("session_gone");
          if (error instanceof HostedCloudError && error.category === "account-limit") throw new CloudTranscriptRefusal("account_unavailable");
          // Embedded pictures can push a page past the byte limit; fewer steps then fit.
          if (error instanceof HostedReplyTooLarge && limit > 1 && !signal.aborted) continue;
          throw error;
        }
      }
    });
    const steps = await transcriptSteps(runtime, page), repeated = page.before !== null && page.before === before;
    // A provider that repeats itself ends the way back, and says nothing of where the session starts.
    const cursor = repeated ? null : page.before;
    if (cursor !== null && cursor.length > CURSOR_LIMIT) throw new HostedCloudError("Cloud transcript continuation is too long", "invalid");
    // Every newer page was empty and nothing is kept: these are the newest steps there are.
    const newest = end || position?.step === null && !(await ports.store.load(key))?.steps.length;
    const kept = page.who ? await ports.store.keep(key, { who: page.who, turn, after: newest ? null : position?.step ?? "", steps, start: page.before === null, at: ports.now(),
      ...(cursor === null ? {} : { before: ports.positions.seal(cursor, cloud.taskId!) }) }) : "off";
    return { steps, kept, start: page.before === null, position: cursor === null ? null : { step: steps[0]?.id ?? position?.step ?? null, cursor } };
  }

  /** Identical reads share one request, which stops when the last window that asked for it is gone. */
  async function providerPage(asked: Asked, position: Position | null, limit: number, signal: AbortSignal, end = position === null): Promise<ReadPage> {
    // The last read of an ended stage never joins one that started while it ran: that page can miss the end.
    const name = JSON.stringify([asked.key, position, limit, asked.live, end]);
    let read = shared.get(name);
    if (!read) {
      const abort = new AbortController();
      const started: SharedRead = { abort, readers: 0, result: fetchPage(asked, position, end, limit, abort.signal).finally(() => { if (shared.get(name) === started) shared.delete(name); }) };
      started.result.catch(() => { /* Every reader below handles it; none may be left. */ });
      shared.set(name, read = started);
    }
    const joined = read;
    joined.readers++; common.windows++;
    const leave = () => { if (--joined.readers === 0) { joined.abort.abort(); if (shared.get(name) === joined) shared.delete(name); } };
    signal.addEventListener("abort", leave, { once: true });
    if (signal.aborted) leave();
    try { return await joined.result; }
    catch (error) {
      // An outage says nothing of the position; an answer that is no outage may be about it.
      if (!(error instanceof CloudTranscriptRefusal)) throw new CloudTranscriptRefusal("unavailable", undefined, position?.cursor != null && (!(error instanceof HostedCloudError) || error.category === "invalid") || undefined);
      throw error.code === "session_gone" && position?.cursor != null ? new CloudTranscriptRefusal("session_gone", undefined, true) : error;
    }
    finally { common.windows--; signal.removeEventListener("abort", leave); }
  }

  const askedFor = async (pipelineId: string, stageId: string, n: number): Promise<Asked | null> => {
    const pipeline = await ports.pipeline(pipelineId), found = cloudAttemptOf(pipeline, stageId, n);
    // Judged before the read: a turn that had ended by now has no step this page can miss.
    return found && { ...found, pipeline: pipeline!, key: cloudAttemptKey(pipeline!, found), live: cloudTurnRunning(pipeline!, found.attempt) };
  };

  /** What the provider lists before the step `id`, looked for from the newest step back: for a position it no longer takes, or none at all. Null when it was not found. */
  async function listedBefore(asked: Asked, id: string, limit: number, signal: AbortSignal): Promise<ReadPage | null> {
    let position: Position | null = null, empty = true, met = false;
    for (let reads = 0; reads < WALK_READS; reads++) {
      const page = await providerPage(asked, position, WALK_STEPS, signal, empty);
      const at: number = met ? page.steps.length : page.steps.findIndex(step => step.id === id), from = Math.max(0, at - limit);
      met ||= at >= 0;
      if (at > 0) return { ...page, steps: page.steps.slice(from, at), position: from ? { step: page.steps[from]!.id, cursor: null } : page.position };
      if (page.position === null) return met && page.start ? { ...page, steps: [] } : null;
      empty &&= !page.steps.length;
      position = page.position;
    }
    return null;
  }

  /** `run`, given up as an outage after `ms`: what is kept is shown instead. */
  async function within<T>(ms: number, signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { reject(new CloudTranscriptRefusal("unavailable")); stop.abort(); }, ms); });
    try { return await Promise.race([run(AbortSignal.any([signal, stop.signal])), late]); } finally { clearTimeout(timer); }
  }

  /** Kept steps pass the check a live read does, with what this machine knows. Null while it cannot say who is signed in. */
  async function mayShow({ pipeline, runtime, attempt, cloud }: Asked, kept: KeptConversation, signal: AbortSignal): Promise<true | null> {
    const standing = await ports.standing(pipeline, runtime, attempt, cloud);
    if (standing.kind === "forbidden") throw new CloudTranscriptRefusal("account_unavailable");
    if (!standing.account) return true;
    const present = await (await ports.client(runtime)).signedIn?.({ account: standing.account, signal }) ?? { state: "unknown" as const };
    if (present.state === "unknown") return null;
    if (present.state === "somebody" && present.who !== kept.who) throw new CloudTranscriptRefusal("login_changed");
    return true;
  }

  async function read(request: CloudTranscriptRequest): Promise<CloudTranscriptReply> {
    const asked = await askedFor(request.pipelineId, request.stageId, request.attempt);
    if (!asked) throw new CloudTranscriptRefusal("not_found");
    const { cloud, key, live } = asked, task = cloud.taskId!, { limit, signal } = request;
    const position = request.before === null ? null : openPosition(request.before, task);
    if (request.before !== null && !position) throw new CloudTranscriptRefusal("position_lost");
    const seal = (at: Position | null) => at && ports.positions.seal(JSON.stringify([at.step !== null && at.step.length > 1_000 ? null : at.step, at.cursor]), task);
    const replyOf = (page: ReadPage): CloudTranscriptReply => ({ steps: page.steps, before: seal(page.position), live });
    const fromProvider = async (at: Position | null, until = signal) => replyOf(await providerPage(asked, at, limit, until));

    // An ordinary refresh of a running stage shows nothing kept, so nothing is looked up for it.
    if (position === null && live && !request.first) return fromProvider(null);
    const kept = await ports.store.load(key), collected = !live && kept?.collected?.end === "known" && kept.collected.polls === cloud.polls;
    /* Codex lists some steps only once the turn has ended, so what was kept while it ran can
     * lack them between two steps that stood side by side. Until the ended turn is collected
     * its provider is asked first, and the kept steps stand in when it does not answer. */
    const from = kept && position?.step != null ? keptStep(kept, position.step) : null;
    /* A collection that was cut read the session again only so far back: what is kept from before that is as it was. */
    const verified = asked.runtime === "codex-cloud" && collected && kept?.collected?.from ? keptStep(kept, kept.collected.from) : null;
    const whole = collected && !(verified && from && from.p <= verified.p);
    const lacking = asked.runtime === "codex-cloud" && !live && !whole;
    /** Whether an answer about the sign-in, or a reader who has gone, leaves nothing to show. */
    const final = (error: unknown) => signal.aborted || error instanceof CloudTranscriptRefusal && ["login_changed", "submitter_unknown"].includes(error.code);
    const wanted = position === null ? !!kept?.steps.length && (request.first || whole) : from !== null;
    let silent: unknown;
    if (wanted && position === null && lacking) try { return await within(OPENING_WAIT_MS, signal, until => fromProvider(null, until)); }
    catch (error) { if (final(error)) throw error; silent = error; }
    if (!kept || !wanted || !await mayShow(asked, kept, signal)) {
      if (silent) throw silent;
      if (position !== null && position.cursor === null) throw new CloudTranscriptRefusal(from ? "unavailable" : "position_lost");
      return fromProvider(position);
    }
    const answer = (steps: KeptStep[], gap = false): CloudTranscriptReply => {
      const { at } = kept, first = steps[0], cursor = first?.before === undefined ? null : ports.positions.open(first.before, task);
      return { steps: steps.map(({ step }) => step), before: !first || first.edge === "start" ? null : seal({ step: first.step.id, cursor }), live,
        stored: { at, ...(whole ? { whole } : {}), ...(whole && kept.collected?.cut && kept.steps[0]?.edge !== "start" ? { cut: true as const } : {}) }, ...(gap ? { gap: true as const } : {}) };
    };
    if (!from) return answer(keptStretch(kept, null, limit, verified));
    if (from.edge === "start" && !lacking) return answer([]);
    const further = keptStretch(kept, from.step.id, limit, verified), gap = from.edge === "unread";
    // A command kept as running may have ended since, and only the provider can say.
    if (!gap && !lacking && (whole || !further.some(({ step }) => step.open))) return answer(further);
    const cursor = position!.cursor ?? (from.before === undefined ? null : ports.positions.open(from.before, task));
    const ask = async (until: AbortSignal): Promise<CloudTranscriptReply> => {
      try {
        if (cursor === null) throw new CloudTranscriptRefusal("position_lost");
        return await fromProvider({ step: from.step.id, cursor }, until);
      } catch (error) {
        if (until.aborted || !(gap || lacking) || !(error instanceof CloudTranscriptRefusal) || !error.position && error.code !== "position_lost") throw error;
        const found = await listedBefore(asked, from.step.id, limit, until);
        if (!found) throw error;
        return replyOf(found);
      }
    };
    try { return await (lacking && further.length ? within(OLDER_WAIT_MS, signal, ask) : ask(signal)); }
    catch (error) {
      if (final(error) || !further.length) throw error;
      return answer(further, gap);
    }
  }

  function openPosition(sealed: string, task: string): Position | null {
    try {
      const value: unknown = JSON.parse(ports.positions.open(sealed, task) ?? "null");
      return Array.isArray(value) && value.length === 2 && value.every(part => part === null || typeof part === "string") ? { step: value[0] as string | null, cursor: value[1] as string | null } : null;
    } catch { return null; }
  }

  return {
    read,
    /** For the collector: one page back through a session whose turn has ended. `end` while every newer page was empty. */
    page: (asked: Asked, position: Position | null, end: boolean, limit: number, signal: AbortSignal) => fetchPage(asked, position, end, limit, signal),
    askedFor,
    windowsReading: () => common.windows > 0,
    store: ports.store,
  };
}
export type CloudTranscriptAccess = ReturnType<typeof createCloudTranscriptAccess>;
export const createCloudTranscriptReader = (overrides: Partial<CloudTranscriptPorts> = {}) => createCloudTranscriptAccess(overrides).read;

/** The route and the pipeline controller are separate bundles of one process; the accounts they read under are the same. */
const processWide = globalThis as typeof globalThis & { __llvCloudTranscriptReads?: Shared };
export const cloudTranscriptAccess = createCloudTranscriptAccess({ positions: installationPositions(), store: cloudTranscriptStore }, processWide.__llvCloudTranscriptReads ??= freshShared());
export const readCloudTranscript = cloudTranscriptAccess.read;
