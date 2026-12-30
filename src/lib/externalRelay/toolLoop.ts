import { chatRightsGuard } from "./chatRights";
import { pageReader, type PageReader, type PageReadResult } from "./pageReader";
import { admittedSeedMedia } from "./mediaInputValidation";
import { createHash } from "node:crypto";
import { ExternalRelayError, isUnknownFeatureRefusal, relayCall } from "./client";
import { GET_MESSAGE_TOOL, isOwnerTool, ownerRateLimitSchema, relayToolAudience, RELAY_OWNER_TOOLS, toolCallResultSchema, visibleRelayTools, type ExternalRelayRequest, type RoundCall, type ToolCallResult } from "./protocol";
import { readRelaySwitches } from "./switches";
import type { PairedRelay } from "./store";
import type { RelayToolCallRecord } from "./answers";
import { redactRequesterCodeText } from "./requesterEnrolmentContract";
import { ACTION_VERIFICATION_MS, ACTION_VERIFICATION_READS, actionOutcomeReads, establishActionOutcome, verificationFailed, type ActionOutcome, type ActionResolution } from "./actionOutcome";

export const RELAY_TOOL_ROUNDS = 8;
// Receipt reads do not admit actions. This bound is also saved by the runner.
export const UNKNOWN_OUTCOME_READS = 3;

export const callableReads = (request: ExternalRelayRequest) =>
  request.delivery === "guest" ? [] : visibleRelayTools(request).filter(tool =>
    tool.mode === "direct" && tool.effect === "read" && tool.parameters);

export const callableTools = (request: ExternalRelayRequest) =>
  request.delivery === "guest" ? [] : visibleRelayTools(request).filter(tool =>
    tool.name !== "read_page" && tool.mode === "direct" && tool.parameters &&
    (tool.effect === "read" || tool.effect === "action" && !!request.input.requester));

export const PAGE_READ_TOOL: import("./protocol").ExternalRelayTool = {
  name: "read_page", summary: "Read one public internet page through the relay URL policy.",
  mode: "direct", effect: "read", parameters: { type: "object", required: ["url"], additionalProperties: false,
    properties: { url: { type: "string" } } },
};
export const roundTools = (request: ExternalRelayRequest, pageRead = false) =>
  [...callableTools(request), ...(pageRead && request.delivery !== "guest" ? [PAGE_READ_TOOL] : [])];
type LoopResolution = ActionResolution & { page?: PageReadResult; refusedBeforeExecution?: boolean };

/** get_message reads only messages this request already names: a row in its
 * conversation, a reply_to on one of those rows, or a reply_to returned by an
 * earlier get_message result of the same request. The chat is never an
 * argument, so a request cannot reach another chat or another request's ids. */
export function messageLedger(request: ExternalRelayRequest) {
  const ids = new Set<string>();
  for (const message of request.input.conversation) {
    ids.add(message.id);
    if (message.reply_to) ids.add(message.reply_to);
  }
  return {
    admits: (args: Record<string, unknown>) => Object.keys(args).length === 1
      && typeof args.message_id === "string" && ids.has(args.message_id),
    /** A complete result row extends the ledger by its own id and reply link. */
    learn(output: string) {
      let row: unknown;
      try { row = JSON.parse(output); } catch { return; }
      if (!row || typeof row !== "object" || Array.isArray(row)) return;
      const { id, reply_to } = row as { id?: unknown; reply_to?: unknown };
      if (typeof id === "string" && id) ids.add(id);
      if (typeof reply_to === "string" && reply_to) ids.add(reply_to);
    },
  };
}

/** Sort at every depth without interpreting JSON keys as object prototypes. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) =>
    `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
export function callBody(request: ExternalRelayRequest, logical: { tool: string; arguments: Record<string, unknown> } | { cursor: string }) {
  const normalized = JSON.parse(canonical(logical)) as typeof logical;
  const call_id = createHash("sha256").update(`delegatus-relay-call\n${request.request_id}\n${canonical(normalized)}`).digest("base64url");
  return "cursor" in normalized
    ? { lease_id: request.lease_id, call_id, cursor: normalized.cursor }
    : { lease_id: request.lease_id, call_id, tool: normalized.tool, arguments: normalized.arguments };
}
export type ToolProjection = {
  media_notes?: string[];
  media_images?: { ref: string; image_index: number }[];
  refusal?: import("./pageUrlPolicy").PageRefusal;
  round: number; tool: string; arguments?: Record<string, unknown>; page_of?: string;
  effect?: "action"; delivered?: true; execution_unknown?: true; summary?: string; expires_in_s?: number;
  outcome?: ActionOutcome;
  refused_before_execution?: true;
  status: string; output: string; truncated: boolean; next_cursor?: string; audience?: string; code?: string;
  /** The service's reason for a failed action and the platform's text for it, as sent. */
  reason_code?: string; reason_text?: string;
};
export type ToolLoopRuntime = { pageRead?: boolean; pageReader?: PageReader; sleep?: (ms: number, signal: AbortSignal) => Promise<void>; now?: () => number; monotonicNow?: () => number; onUnknownFeature?: () => Promise<unknown>;
  /** Successful read-image downloads owned by this request's media collector. */
  seedMediaRefs?: ReadonlySet<string>; seedRefusal?: (ref: string) => string;
  deferredSeeds?: { has: (ref: string) => boolean; fetch: (ref: string, signal: AbortSignal) => Promise<void> } };
export async function toolSleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}
/** Request-local projections; the request ledger fences dispatch, and the service owns action outcomes. */
export function createToolLoop(relay: PairedRelay, request: ExternalRelayRequest, lease: {
  signal: AbortSignal; lose: (confirmed?: boolean) => void; ack: () => Promise<boolean>; beforeSend?: () => void | Promise<void>; deadlineAt?: number;
  verificationBudget?: (callId: string, deadlineAt: number, consume: boolean | "send") => Promise<{ deadlineAt: number; reads: number; allowed: boolean; recovering?: boolean }>;
}, runtime: ToolLoopRuntime = {}, onProgress?: (tool: string, done: boolean, failed: boolean) => void, onToolState?: (pending: boolean) => void) {
  // I8/C8 admission and the authoritative index belong to the service. The
  // feature gates only the amended owner semantics; legacy 2a owner reads stay.
  const tools = roundTools(request, runtime.pageRead);
  const mayQuote = relayToolAudience(request);
  const ownerToolsEnabled = readRelaySwitches().owner_tools && relay.features?.includes(RELAY_OWNER_TOOLS);
  const effectOf = (name: string) => name === "read_page" ? "read" : request.input.tools?.find((tool) => tool.name === name)?.effect;
  const cache = new Map<string, Promise<LoopResolution>>();
  const messages = messageLedger(request);
  const cursors = new Map<string, string>();
  const accounted = new Set<string>();
  const projected = new Set<string>();
  const results: ToolProjection[] = [];
  const rights = chatRightsGuard(relay.id, request);
  function presented(rows: ToolProjection[]) {
    for (const row of rows) if (row.tool === "get_chat_rights" && row.arguments)
      rights.presented(row, callBody(request, { tool: row.tool, arguments: row.arguments }).call_id);
  }
  const records: RelayToolCallRecord[] = [];
  let sent = 0;
  let remaining = 16;
  let outputBytes = 0;
  let terminal = false;
  let actionSent = false;
  const possibleOwnerActions = new Set<string>();
  let sawUnknown = false;
  // Authorization/version rejection stops siblings without ending the lease.
  let rejectionCode: string | undefined;
  const rejected = new AbortController();
  const callSignal = AbortSignal.any([lease.signal, rejected.signal]);
  const now = runtime.now ?? Date.now;
  const sleep = runtime.sleep ?? toolSleep;
  const wait = async (ms: number) => {
    try { await sleep(ms, callSignal); }
    catch (error) { if (lease.signal.aborted || !rejectionCode) throw error; }
  };
  const callsLeft = () => terminal ? 0 : Math.max(0, Math.min(remaining, 16 - sent));
  // Preflight the complete list before any download. Dispatch still requires
  // every ref to be in the downloaded set, including after lease and DNS waits.
  const deferred = runtime.deferredSeeds;
  const candidates = deferred ? {
    has: (ref: string) => runtime.seedMediaRefs?.has(ref) || deferred.has(ref),
  } : runtime.seedMediaRefs;
  const seedRefusal = (refs: unknown, available: typeof candidates) => {
    const refused = Array.isArray(refs) && refs.find(ref => typeof ref === "string" && !available?.has(ref));
    return typeof refused === "string" ? runtime.seedRefusal?.(refused) ?? "media_ref_unavailable_or_expired" : "seed_refs_invalid";
  };
  async function send(body: ReturnType<typeof callBody>, tool: string): Promise<LoopResolution> {
    const seeds = body.arguments?.seed_media_refs;
    // Keep a local refusal distinguishable from a service response with the same code.
    const invalidSeed = seeds ? new ExternalRelayError("invalid_arguments", 400) : undefined;
    const seedsValid = () => !body.arguments || admittedSeedMedia(request, body.arguments, runtime.seedMediaRefs, now());
    const checkSeeds = () => {
      if (invalidSeed && !seedsValid()) throw invalidSeed;
    };
    const beforeSend = async () => { checkSeeds(); await lease.beforeSend?.(); checkSeeds(); };
    if (!await lease.ack()) {
      lease.lose(); lease.signal.throwIfAborted();
      if (seeds) throw new ExternalRelayError("lease_lost", 409);
    }
    lease.signal.throwIfAborted();
    let seedDispatched = false;
    const seedDenied = (output: string): LoopResolution => {
      if (output === "lease_lost") throw new ExternalRelayError("lease_lost", 409);
      // Release the action's reservation only before its first POST.
      if (!seedDispatched) sent--;
      return { result: null, code: "invalid_arguments", output, refusedBeforeExecution: true };
    };
    // Without a collector, admittedSeedMedia checks the original expiry directly.
    const seedFailure = () => seedDenied(runtime.seedMediaRefs ? seedRefusal(seeds, runtime.seedMediaRefs) : "media_ref_expired");
    if (deferred && Array.isArray(seeds)) {
      for (const ref of seeds) {
        if (runtime.seedMediaRefs?.has(ref)) continue;
        if (!deferred.has(ref)) return seedDenied(runtime.seedRefusal?.(ref) ?? "media_ref_unavailable");
        await lease.beforeSend?.();
        callSignal.throwIfAborted();
        try { await deferred.fetch(ref, callSignal); }
        catch (error) {
          callSignal.throwIfAborted();
          if (!(error instanceof ExternalRelayError) || error.code === "lease_lost") throw error;
          return seedDenied(["too_large", "unsupported_media_type", "media_ref_expired", "media_unavailable", "download_deadline"].includes(error.code)
            ? error.code : "media_ref_unavailable");
        }
      }
    }
    if (invalidSeed && !seedsValid()) return seedFailure();
    const action = effectOf(tool) === "action";
    const verifyingRead = action && Object.hasOwn(actionOutcomeReads, tool) ? actionOutcomeReads[tool] : undefined;
    const owner = ownerToolsEnabled && isOwnerTool(tools.find((item) => item.name === tool)!);
    if (verifyingRead) {
      const monotonicNow = runtime.monotonicNow ?? (() => performance.now());
      let deadlineAt = Math.min(now() + ACTION_VERIFICATION_MS, (lease.deadlineAt ?? Infinity) - 1000);
      const monotonicDeadline = monotonicNow() + Math.max(0, deadlineAt - now());
      let recovering = false;
      try {
        if (lease.verificationBudget) {
          const saved = await lease.verificationBudget(body.call_id, deadlineAt, "send");
          deadlineAt = Math.min(deadlineAt, saved.deadlineAt);
          recovering = saved.recovering === true;
          if (!saved.allowed || recovering && saved.reads >= ACTION_VERIFICATION_READS) {
            terminal = true; sawUnknown = true;
            return verificationFailed(tool, "saved verification bound exhausted");
          }
        }
      } catch (error) {
        lease.signal.throwIfAborted();
        terminal = true; sawUnknown = true;
        return verificationFailed(tool, error instanceof ExternalRelayError ? error.code : "saved verification bound unavailable");
      }
      const resolution = await establishActionOutcome(tool, async (signal, check, initial) => {
        const checkBounds = () => {
          check();
          if (now() >= deadlineAt || monotonicNow() >= monotonicDeadline) throw new ExternalRelayError("verification_deadline", 409);
        };
        checkBounds();
        if (!initial) {
          if (!await lease.ack()) { lease.lose(); lease.signal.throwIfAborted(); }
          checkBounds();
          if (lease.verificationBudget && !(await lease.verificationBudget(body.call_id, deadlineAt, true)).allowed)
            throw new ExternalRelayError("verification_limit", 409);
          checkBounds();
        }
        if (owner) possibleOwnerActions.add(body.call_id);
        else actionSent = true;
        try {
          const response = await relayCall(relay.api_base, `/requests/${encodeURIComponent(request.request_id)}/tool-calls`, "POST", body,
            relay.credential, { timeoutMs: 30_000, maxBytes: 65_536, signal,
              beforeSend: async () => { checkBounds(); await lease.beforeSend?.(); checkBounds(); } });
          checkBounds();
          const parsed = toolCallResultSchema.safeParse(response.body);
          if (!parsed.success || parsed.data.call_id !== body.call_id || parsed.data.tool !== tool || parsed.data.effect !== "action")
            throw new ExternalRelayError("malformed");
          if (!parsed.data.replayed) remaining = Math.min(remaining, parsed.data.calls_remaining);
          if (!parsed.data.replayed && parsed.data.calls_remaining === 0 || parsed.data.delivered || parsed.data.status !== "ok" && parsed.data.status !== "error") terminal = true;
          return parsed.data;
        } catch (error) {
          if (isUnknownFeatureRefusal(error)) await runtime.onUnknownFeature?.();
          if (error instanceof ExternalRelayError && (error.status === 404 || error.status === 409 && error.code === "lease_lost")) lease.lose(true);
          if (error instanceof ExternalRelayError && [401, 426].includes(error.status)) rejectionCode = error.code;
          throw error;
        }
      }, callSignal, { now: monotonicNow, sleep, initial: !recovering,
        budgetMs: Math.max(0, Math.min(deadlineAt - now(), monotonicDeadline - monotonicNow())) });
      if (recovering || resolution.outcome === "verification_failed") terminal = true;
      if (resolution.outcome === "verification_failed") sawUnknown = true;
      if (rejectionCode) { terminal = true; rejected.abort(); }
      return resolution;
    }
    let lastUnknown: ToolCallResult | undefined;
    let recoveringReceipt = false;
    const unknown = async (initial: ToolCallResult | undefined = lastUnknown): Promise<ActionResolution> => {
      terminal = true;
      sawUnknown = true;
      return { result: initial ?? null, unknown: true, output: `The outcome of ${tool} remains unknown.`,
        ...(recoveringReceipt && !initial ? { outcome: "verification_failed" as const } : {}) };
    };
    let receiptDeadline = Math.min(now() + 360_000, (lease.deadlineAt ?? Infinity) - 1000);
    // The ledger stores wall-clock deadlines; the injected loop clock also
    // drives pending waits and relative confirmation expiry in rehearsals.
    let savedReceiptDeadline = Date.now() + Math.max(0, receiptDeadline - now());
    if (action && lease.verificationBudget) {
      try {
        const saved = await lease.verificationBudget(body.call_id, savedReceiptDeadline, "send");
        savedReceiptDeadline = Math.min(savedReceiptDeadline, saved.deadlineAt);
        receiptDeadline = Math.min(receiptDeadline, now() + Math.max(0, savedReceiptDeadline - Date.now()));
        recoveringReceipt = saved.recovering === true;
        if (!saved.allowed || recoveringReceipt && saved.reads >= UNKNOWN_OUTCOME_READS) return unknown();
      } catch (error) {
        lease.signal.throwIfAborted();
        return { ...await unknown(), code: error instanceof ExternalRelayError ? error.code : "verification_bound_unavailable" };
      }
    }
    let ambiguous = recoveringReceipt;
    let reconciling = recoveringReceipt;
    let receiptReads = 0;
    const refused = async (code?: string): Promise<ActionResolution> => {
      if (action && ambiguous) return { ...await unknown(lastUnknown ? { ...lastUnknown, output: "", truncated: false, code: undefined } : undefined), code };
      // A wire refusal proves this owner call was not admitted. Other calls'
      // markers and any earlier uncertainty in this call still block handoff.
      if (owner) possibleOwnerActions.delete(body.call_id);
      return { result: null, code, output: "The call could not be completed." };
    };
    const unfinished = () => action ? unknown(lastUnknown) : { result: null, output: "The read did not finish." };
    const started = now();
    let failures = 0;
    let unavailable = 0;
    let pending = false;
    let onlyRateLimited = true;
    while (!lease.signal.aborted) {
      if (rejectionCode) return refused(rejectionCode);
      if (pending && now() - started >= 330_000) return unfinished();
      try {
        if (reconciling) {
          if (receiptReads >= UNKNOWN_OUTCOME_READS || now() >= receiptDeadline) return unknown(lastUnknown);
          receiptReads++;
          if (!await lease.ack()) { lease.lose(); lease.signal.throwIfAborted(); }
          if (lease.verificationBudget && !(await lease.verificationBudget(body.call_id, savedReceiptDeadline, true)).allowed)
            return unknown(lastUnknown);
          if (now() >= receiptDeadline) return unknown(lastUnknown);
        }
        const markSent = () => {
          if (owner) possibleOwnerActions.add(body.call_id);
          else actionSent = true;
        };
        if (action && !seeds) markSent();
        const response = await relayCall(relay.api_base, `/requests/${encodeURIComponent(request.request_id)}/tool-calls`, "POST", body,
          relay.credential, { timeoutMs: 30_000, maxBytes: 65_536, signal: callSignal, beforeSend: async () => {
            if (reconciling && now() >= receiptDeadline) throw new ExternalRelayError("verification_deadline", 409);
            await beforeSend();
            if (reconciling && now() >= receiptDeadline) throw new ExternalRelayError("verification_deadline", 409);
          }, prepareBody: () => {
            checkSeeds();
            if (action && seeds) { seedDispatched = true; markSent(); }
            return body;
          } });
        if (reconciling && now() >= receiptDeadline) return unknown(lastUnknown);
        if (rejectionCode) return refused(rejectionCode);
        const parsed = toolCallResultSchema.safeParse(response.body);
        if (!parsed.success || parsed.data.call_id !== body.call_id || parsed.data.tool !== tool) throw new ExternalRelayError("malformed");
        const result = parsed.data;
        onlyRateLimited = false;
        // Concurrent responses and historical replays must never replenish the budget.
        if (!result.replayed) remaining = Math.min(remaining, result.calls_remaining);
        // Only a fresh admission snapshot can close the new-call budget; admitted receipts still poll.
        if (action && !result.replayed && result.calls_remaining === 0 || result.code === "too_many_calls" || result.delivered || ["confirmation_pending", "outcome_unknown"].includes(result.status)) terminal = true;
        // A refused receipt read cannot disclose the earlier result's text.
        if (action && result.status === "denied" && lastUnknown)
          lastUnknown = { ...lastUnknown, output: "", truncated: false, code: undefined };
        // Reauthorization closes new actions. A refused receipt read keeps
        // the unknown outcome and its denial code.
        if (action && result.status === "denied" && result.code !== "unavailable") {
          terminal = true;
          if (reconciling) return { ...await unknown(), code: result.code };
        }
        if (action && result.status === "outcome_unknown") {
          ambiguous = true;
          lastUnknown = result;
          if (!mayQuote(result.audience) || receiptReads >= UNKNOWN_OUTCOME_READS)
            return unknown(result);
          reconciling = true;
          await wait(1000);
          continue;
        }
        if (!action && !mayQuote(result.audience)) return { result };
        if (result.status === "pending") {
          pending = true;
          if (action) ambiguous = true;
          if (now() - started >= 330_000) return unfinished();
          await wait(Math.min((result.retry_after_s ?? 1) * 1000, 330_000 - (now() - started)));
          continue;
        }
        if (result.status === "denied" && result.code === "unavailable") {
          if (action) ambiguous = true;
          if (unavailable++ < 2) {
            await wait((result.retry_after_s ?? 1) * 1000);
            continue;
          }
          if (action) {
            return { ...await unknown(lastUnknown ?? result), code: result.code };
          }
        }
        return { result };
      } catch (error) {
        if (lease.signal.aborted) throw error;
        if (invalidSeed && error === invalidSeed && !ambiguous) return seedFailure();
        if (isUnknownFeatureRefusal(error)) await runtime.onUnknownFeature?.();
        if (rejectionCode) return refused(rejectionCode);
        if (error instanceof ExternalRelayError) {
          if (error.status === 404 || (error.status === 409 && error.code === "lease_lost")) {
            lease.lose(true); throw error;
          }
          if ([401, 426].includes(error.status)) {
            terminal = true;
            rejectionCode = error.code;
            rejected.abort();
          }
          if (action && error.status === 409 && error.code === "call_conflict") return unknown();
          if ([400, 401, 413, 426].includes(error.status) || !action && error.status === 409)
            return refused(error.code);
          if (error.status === 429) {
            const nonAdmission = ownerRateLimitSchema.safeParse(error.payload);
            if (!owner || nonAdmission.success) {
              if (++failures > 3) {
                if (owner && onlyRateLimited) sent--;
                return refused(error.code);
              }
              await wait((owner && nonAdmission.success ? nonAdmission.data.error.retry_after_s
                : Math.min(60, Math.max(1, error.retryAfterSeconds ?? 1))) * 1000);
              continue;
            }
          }
        }
        // Only the wire-defined refusals above prove non-admission. Any other
        // response (including a redirect or HTTP timeout) leaves fate unresolved.
        ambiguous = true;
        onlyRateLimited = false;
        if (++failures > 3) return action ? unknown() : refused();
        await wait(1000 * 2 ** (failures - 1));
      }
    }
    lease.signal.throwIfAborted();
    throw new Error("tool loop aborted");
  }
  async function runCalls(calls: RoundCall[], round: number, deferPresentation = false) {
    const allowance = Math.min(4, callsLeft());
    let roundAction: string | undefined;
    let releaseReads!: () => void;
    const readsSettled = new Promise<void>((resolve) => { releaseReads = resolve; });
    // Reserve the action identity immediately, but release its send only after reads settle.
    const scheduled = calls.map((call, index) => {
      const local = (code: string, output = "") => ({ call, local: true, body: null, task: Promise.resolve<LoopResolution>({ result: null, code, output }) });
      if (index >= allowance) return local("too_many_calls");
      if (!tools.some((tool) => tool.name === call.tool)) return local("not_permitted");
      let logical: Parameters<typeof callBody>[1];
      if (call.cursor !== null) {
        if (cursors.get(call.cursor) !== call.tool) return local("invalid_arguments");
        logical = { cursor: call.cursor };
      } else {
        let args: unknown;
        try { args = JSON.parse(call.arguments); } catch { return local("invalid_arguments"); }
        if (!args || typeof args !== "object" || Array.isArray(args)) return local("invalid_arguments");
        if (call.tool === "read_page" && (Object.keys(args).length !== 1 || typeof (args as { url?: unknown }).url !== "string")) return local("invalid_arguments");
        if (call.tool === GET_MESSAGE_TOOL && !messages.admits(args as Record<string, unknown>))
          return local("invalid_arguments", "message_id must be a message id from this request's conversation or a reply_to returned by get_message.");
        if (Object.hasOwn(args, "seed_media_refs")) {
          if (!["generate_image", "update_self_profile_photo"].includes(call.tool)) return local("invalid_arguments", "seed_tool_unsupported");
          const properties = tools.find(tool => tool.name === call.tool)?.parameters?.properties;
          const seedSchema = properties && typeof properties === "object" && !Array.isArray(properties)
            ? (properties as Record<string, unknown>).seed_media_refs : undefined;
          if (!seedSchema || typeof seedSchema !== "object" || Array.isArray(seedSchema) || (seedSchema as Record<string, unknown>).type !== "array")
            return local("invalid_arguments", "seed_refs_not_advertised");
          if (!admittedSeedMedia(request, args as Record<string, unknown>, candidates, now())) {
            const refs = (args as Record<string, unknown>).seed_media_refs;
            return local("invalid_arguments", seedRefusal(refs, candidates));
          }
        }
        logical = { tool: call.tool, arguments: args as Record<string, unknown> };
      }
      const body = callBody(request, logical);
      if (Buffer.byteLength(JSON.stringify(body)) > 65_536) return local("invalid_arguments");
      const action = effectOf(call.tool) === "action";
      if (action && roundAction && roundAction !== body.call_id)
        return local("too_many_calls", "One action per round; call it again next round if it is still needed.");
      if (action) roundAction = body.call_id;
      let task = cache.get(body.call_id);
      if (!task) {
        if (!action) sent++;
        const tool = tools.find((tool) => tool.name === call.tool)!;
        task = (async () => {
          if (action) {
            await readsSettled;
            lease.signal.throwIfAborted();
            if (rejectionCode || callsLeft() === 0) return { result: null, code: "too_many_calls", output: "", refusedBeforeExecution: true };
            sent++;
          }
          onToolState?.(true);
          if (!tool.audience) onProgress?.(call.tool, false, false);
          const response: Promise<LoopResolution> = call.tool === "read_page" && "arguments" in body
            ? (async () => {
              if (!await lease.ack()) { lease.lose(); lease.signal.throwIfAborted(); }
              lease.signal.throwIfAborted();
              return { result: null, page: await (runtime.pageReader ?? pageReader).readPublicPage(body.arguments!.url as string,
                { signal: callSignal, deadlineAt: lease.deadlineAt }) };
            })() : call.tool === "change_chat_rights" && action && body.arguments
              ? rights.change(body.arguments, body.call_id, !!lease.verificationBudget, () => send(body, call.tool))
              : call.tool === "get_chat_rights" && body.arguments
                ? rights.read(body.arguments, body.call_id, () => send(body, call.tool)) : send(body, call.tool);
          return onToolState ? response.finally(() => onToolState(false)) : response;
        })().then((value) => {
          if (value.code === "rights_read_required") { cache.delete(body.call_id); sent--; }
          if (!tool.audience && (!value.result || !value.result.audience)) onProgress?.(call.tool, true, (value.page?.status ?? value.result?.status) !== "ok");
          return value;
        });
        cache.set(body.call_id, task);
      }
      return { call, local: call.tool === "read_page", body, task };
    });
    const projections = new Map<number, ToolProjection>();
    const rows = new Map<number, RelayToolCallRecord>();
    function project(index: number, value: Awaited<typeof scheduled[number]["task"]>) {
      const { call, body } = scheduled[index]!;
      const local = scheduled[index]!.local || value.refusedBeforeExecution === true;
      const action = effectOf(call.tool) === "action";
      const raw = value.result;
      const page = "page" in value ? value.page as PageReadResult | undefined : undefined;
      const withheld = !!raw && !mayQuote(raw.audience);
      const actionErrorMessage = raw?.code === "insufficient_balance" ? "Insufficient balance."
        : raw?.code === "unrecognized_service_code" ? "The action failed." : undefined;
      // Service text can quote chat history, so pending enrolment codes never
      // reach an agent, its transcript or its report through a tool result.
      let output = redactRequesterCodeText(withheld ? "" : value.outcome === "verification_failed" ? value.output ?? "" : actionErrorMessage ?? raw?.output ?? page?.output ?? value.output ?? "");
      let code = withheld && !action ? "not_permitted" : raw?.code ?? page?.code ?? value.code;
      let status = withheld && !action ? "denied" : raw?.status ?? page?.status ?? ("unknown" in value && value.unknown ? "outcome_unknown" : local ? "denied" : "error");
      if (withheld && action) terminal = true;
      let truncated = !withheld && (raw?.truncated ?? page?.truncated ?? false);
      if (body && code !== "rights_read_required" && !accounted.has(body.call_id)) {
        accounted.add(body.call_id);
        const bytes = Buffer.byteLength(output);
        if (outputBytes + bytes > 65_536) {
          output = ""; terminal = true;
          if (action) truncated = true;
          else { code = "quota_exhausted"; status = "denied"; }
        }
        else outputBytes += bytes;
      }
      // Store each logical result once: repeated calls cannot grow the prompt.
      const duplicate = body && projected.has(body.call_id);
      const projection: ToolProjection = { round, tool: call.tool,
        ...(body && "arguments" in body ? { arguments: body.arguments } : call.cursor ? { page_of: call.cursor } : {}),
        status, output, truncated,
        ...(page?.refusal ? { refusal: page.refusal } : {}),
        ...(action ? { effect: "action" as const } : {}),
        ...(action && (local || call.tool === "change_chat_rights" && !withheld && !value.unknown && raw?.status === "denied"
          && raw.code === "not_permitted" && raw.reason_code) ? { refused_before_execution: true as const } : {}),
        ...(value.outcome ? { outcome: value.outcome } : {}),
        ...(action && raw && "unknown" in value && value.unknown ? { execution_unknown: true as const } : {}),
        ...(action && raw?.delivered ? { delivered: true as const } : {}),
        ...(action && !withheld && raw?.status === "confirmation_pending" ? {
          ...(raw.summary !== undefined ? { summary: redactRequesterCodeText(raw.summary) } : {}),
          ...(raw.expires_at ? { expires_in_s: Math.max(0, Math.ceil((Date.parse(raw.expires_at) - now()) / 1000)) } : {}),
        } : {}),
        ...(!action && !withheld && raw?.cursor ? { next_cursor: raw.cursor } : {}),
        ...(!withheld && raw?.audience ? { audience: raw.audience } : {}),
        ...(code && !(withheld && actionErrorMessage) ? { code } : {}),
        ...(!withheld && raw?.reason_code ? { reason_code: raw.reason_code } : {}),
        ...(!withheld && raw?.reason_text ? { reason_text: redactRequesterCodeText(raw.reason_text) } : {}),
      };
      if (!duplicate) {
        projections.set(index, projection);
        if (body && code !== "rights_read_required") projected.add(body.call_id);
      }
      if (!action && !withheld && raw?.cursor) cursors.set(raw.cursor, call.tool);
      if (call.tool === GET_MESSAGE_TOOL && !withheld && raw?.status === "ok" && !raw.truncated) messages.learn(raw.output);
      rows.set(index, { round, tool: call.tool, page: call.cursor !== null, status: raw?.status ?? status,
        code: page?.refusal?.class ?? raw?.code ?? code ?? null, audience: raw?.audience ?? null,
        truncated: raw?.truncated ?? page?.truncated ?? false, replayed: raw?.replayed ?? false, withheld, local: local || !raw,
        ...(actionErrorMessage ? { message: actionErrorMessage } : {}),
        ...(value.outcome ? { outcome: value.outcome } : {}),
        ...(action ? { effect: "action" as const } : {}),
        ...(action && raw?.delivered ? { delivered: true as const } : {}) });
    }
    const readIndexes = scheduled.flatMap((item, index) => effectOf(item.call.tool) !== "action" ? [index] : []);
    const reads = await Promise.allSettled(readIndexes.map((index) => scheduled[index]!.task));
    for (const [offset, value] of reads.entries()) if (value.status === "fulfilled") project(readIndexes[offset]!, value.value);
    releaseReads();
    // Settle every sibling before propagating lease loss; no detached rejection.
    const settled = await Promise.allSettled(scheduled.map((item) => item.task));
    lease.signal.throwIfAborted();
    for (const [index, value] of settled.entries()) {
      if (value.status === "rejected") throw value.reason;
      const { call } = scheduled[index]!;
      const action = effectOf(call.tool) === "action";
      if (action) project(index, value.value);
      const projection = projections.get(index);
      if (projection) results.push(projection);
      records.push(rows.get(index)!);
    }
    if (!deferPresentation) presented([...projections.values()]);
    if (!calls.length) terminal = true;
  }
  return { tools, results, records, callsLeft, runCalls, presented, get actionSent() { return actionSent || possibleOwnerActions.size > 0; }, get sawUnknown() { return sawUnknown; } };
}
