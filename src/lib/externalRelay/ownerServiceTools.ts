import { withRelayImages, relayImages, relayImageGuard } from "./ownerToolContent";
import type { createToolResultMedia } from "./toolResultMedia";
import { z } from "zod";
import type { ExternalRelayRequest } from "./protocol";
import type { PairedRelay, RelayTargetSettings } from "./store";
import { canonical, createToolLoop, RELAY_TOOL_ROUNDS, toolSleep, type ToolLoopRuntime, type ToolProjection } from "./toolLoop";
import { compactToolIndex, describeToolIndex, type ToolGuidance } from "./toolIndex";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { ExternalRelayError } from "./client";

export const relayServiceToolsSchema = z.object({
  op: z.enum(["list", "describe", "call"]),
  query: z.string().min(1).max(200).optional(),
  names: z.array(z.string().min(1).max(64)).min(1).max(16).optional(),
  calls: z.array(z.object({ tool: z.string().min(1).max(64),
    arguments: z.record(z.string(), z.unknown()), cursor: z.string().max(64).nullable().optional() })).min(1).max(4).optional(),
});
type Args = z.infer<typeof relayServiceToolsSchema>;
type BatchReply = { status: string; results: (ToolProjection & { note?: string } | { tool: string; status: string })[]; callsLeft: number; actionSent: boolean };
type Adapter = ReturnType<typeof openOwnerServiceTools>;
const shared = globalThis as typeof globalThis & { __llvRelayOwnerServiceTools?: Map<string, Adapter>; __llvRelayOwnerServiceConversations?: Map<string, Adapter> };
const registry = () => shared.__llvRelayOwnerServiceTools ??= new Map();
const conversations = () => shared.__llvRelayOwnerServiceConversations ??= new Map();
const note = (result: ToolProjection): string | undefined => {
  if (result.outcome === "done") return "The action was performed.";
  if (result.outcome === "not_done") return "The action was not performed.";
  if (result.outcome === "verification_failed") return `Verification failed: the saved outcome for ${result.tool} could not be read.`;
  if (result.status === "confirmation_pending") return "Confirmation was requested in the chat; the action has not run. Tell the owner and make no further call.";
  if (result.status === "outcome_unknown" || result.status === "execution_unknown" || result.execution_unknown) return "The action may have happened. Say so; do not repeat it.";
  if (result.effect === "action" && result.status === "denied" && !result.refused_before_execution) return "This denial may hide a completed effect. Do not repeat the action.";
  if (result.delivered) return "The service already posted this result in the chat.";
  if (result.truncated && result.next_cursor) return "The result is truncated. Use next_cursor with this same tool to read the next page.";
};

/** One live request owns one loop; no lease or credential crosses the MCP boundary. */
export function openOwnerServiceTools(relay: PairedRelay, target: RelayTargetSettings, request: ExternalRelayRequest,
  guidance: ToolGuidance[], lease: Parameters<typeof createToolLoop>[2],
  runtime: ToolLoopRuntime, authorize: () => boolean | Promise<boolean>, media?: ReturnType<typeof createToolResultMedia>) {
  const closed = new AbortController();
  const signal = AbortSignal.any([lease.signal, closed.signal]);
  let open = true;
  let conversationReady: (() => boolean) | undefined;
  // Disposal waits for in-flight downloads. A download's own guard can
  // revoke the adapter immediately and leave disposal to the outer caller.
  const check = async (downloading = false) => {
    if (!await authorize()) {
      open = false; closed.abort();
      if (!downloading) await media?.dispose();
    }
    signal.throwIfAborted();
  };
  const loop = createToolLoop(relay, request, { signal, deadlineAt: lease.deadlineAt, verificationBudget: lease.verificationBudget, lose: lease.lose, beforeSend: check, ack: async () => {
    await check(); const acknowledged = await lease.ack(); await check(); return acknowledged;
  } }, { ...runtime, seedMediaRefs: media?.seedRefs ?? runtime.seedMediaRefs, seedRefusal: media?.seedRefusal ?? runtime.seedRefusal,
    deferredSeeds: media ? {
      has: media.deferredSeeds.has,
      fetch: (ref, signal) => media.deferredSeeds.fetch(ref, signal, () => check(true)),
    } : runtime.deferredSeeds, sleep: async (ms, sleepSignal) => {
    await check(); await (runtime.sleep ?? toolSleep)(ms, sleepSignal); await check();
  } });
  const described = new Set<string>();
  const batches = new Map<string, Promise<BatchReply>>();
  const mediaResults = new WeakMap<object, ToolProjection[]>();
  let active: { key: string; promise: Promise<BatchReply> } | null = null;
  let rounds = 0;
  let closing: Promise<void> | null = null;
  const adapter = {
    requestId: request.request_id, relayId: relay.id, targetId: target.id,
    // Cloud JSON calls and a local fallback share effects, budgets and deduplication.
    loop,
    get records() { return loop.records; },
    get actionSent() { return loop.actionSent; },
    get sawUnknown() { return loop.sawUnknown; },
    get available() { return open && !signal.aborted; },
    bindConversation(conversationId: string, ready?: () => boolean) {
      const prior = conversations().get(conversationId);
      if (prior && prior !== adapter) throw new Error("owner service conversation already registered");
      conversationReady = ready;
      conversations().set(conversationId, adapter);
    },
    unbindConversation(conversationId: string) {
      if (conversations().get(conversationId) === adapter) conversations().delete(conversationId);
    },
    get readyForConversation() { return !conversationReady || conversationReady(); },
    async op(args: Args, waitMs: number) {
      await check();
      if (args.op === "list") {
        const terms = (args.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
        return { tools: compactToolIndex(request).filter(tool => terms.every(term => `${tool.name} ${tool.summary}`.toLowerCase().includes(term))) };
      }
      if (args.op === "describe") {
        const result = describeToolIndex(request, args.names ?? [], guidance);
        for (const tool of result.tools) if (tool.mode === "direct") described.add(tool.name);
        return result;
      }
      const calls = args.calls;
      if (!calls?.length) return { status: "invalid_arguments" };
      // Bound canonical keys even when called directly by a binding, before loop admission.
      if (Buffer.byteLength(JSON.stringify(calls)) > 4 * 65_536) return { status: "invalid_arguments" };
      const key = canonical(calls.map(call => ({ ...call, cursor: call.cursor ?? null })));
      const cached = batches.get(key);
      if (active && active.key !== key) return { status: "busy" };
      let batch = cached;
      if (!batch) {
        const needsDescription = calls.filter(call => loop.tools.some(tool => tool.name === call.tool && tool.effect === "action") && !described.has(call.tool));
        if (needsDescription.length) return { status: "describe_first", tools: needsDescription.map(call => call.tool) };
        if (rounds >= RELAY_TOOL_ROUNDS - 1) return { status: "too_many_calls", callsLeft: 0 };
        const start = loop.results.length;
        const round = ++rounds;
        batch = (async (): Promise<BatchReply> => {
          try {
            await loop.runCalls(calls.map(call => ({ tool: call.tool, arguments: JSON.stringify(call.arguments), cursor: call.cursor ?? null })), round, true);
            const identity = (tool: string, argumentsValue: unknown, cursor?: string | null) => canonical({ tool, arguments: cursor ? null : argumentsValue, cursor: cursor ?? null });
            const seen = new Set(loop.results.slice(0, start).filter(result => result.arguments || result.page_of)
              .map(result => identity(result.tool, result.arguments, result.page_of)));
            const added = loop.results.slice(start);
            await media?.collect(added);
            await check();
            const repeated = calls.flatMap(call => {
              const key = identity(call.tool, call.arguments, call.cursor);
              if (seen.has(key)) return [{ tool: call.tool, status: "repeated" }];
              seen.add(key); return [];
            });
            // Preserve every loop projection, including local denials. Only
            // calls omitted by its deduplication need a repeated marker.
            const results: BatchReply["results"] = added.map(result => {
              const explanation = note(result);
              return { ...result, ...(explanation ? { note: explanation } : {}) };
            });
            results.push(...repeated.slice(0, calls.length - added.length));
            const reply = { status: "completed", results, callsLeft: loop.callsLeft(), actionSent: loop.actionSent };
            mediaResults.set(reply, added); return reply;
          } catch (error) {
            if (error instanceof ExternalRelayError && error.status === 409 && error.code === "lease_lost" && error.payload) lease.lose(true);
            return { status: "relay_tools_unavailable", results: [], callsLeft: 0, actionSent: loop.actionSent };
          }
        })();
        batches.set(key, batch);
        active = { key, promise: batch };
        void batch.then(() => { if (active?.key === key) active = null; });
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const reply = await Promise.race([batch, new Promise<{ status: string }>(resolve => {
          timer = setTimeout(() => resolve({ status: "in_progress" }), Math.min(20_000, Math.max(0, waitMs)));
        })]);
        await check();
        const originals = mediaResults.get(reply) ?? [];
        const presentation = await media?.images(originals);
        const images = presentation?.content ?? [];
        const projections = presentation?.projections ?? originals;
        await check();
        if (originals.some(row => row.code === "rights_read_required")) batches.delete(key);
        loop.presented(originals);
        return withRelayImages({ ...reply, ...("results" in reply ? { results: reply.results.map((result, index) => ({ ...result, ...(projections[index] ? { media_notes: projections[index]!.media_notes, media_images: projections[index]!.media_images } : {}) })) } : {}) }, images,
          images.length ? () => { if (!adapter.available) throw new Error("media_unavailable"); media?.assertImages(projections); } : undefined);
      } catch (error) {
        // The caller already passed initial admission. Preserve the original
        // bounded completion for an interrupted batch, withholding all media.
        if (!adapter.available) return { status: "relay_tools_unavailable", results: [], callsLeft: 0, actionSent: loop.actionSent };
        throw error;
      } finally { if (timer) clearTimeout(timer); }
    },
    close(status = "cancelled"): Promise<void> {
      open = false;
      for (const [conversationId, owner] of conversations()) if (owner === adapter) conversations().delete(conversationId);
      return closing ??= (async () => {
        if (status === "done" && active) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try { await Promise.race([active.promise, new Promise<void>(resolve => { timer = setTimeout(resolve, 30_000); })]); }
          finally { if (timer) clearTimeout(timer); }
        }
        closed.abort();
        if (active) await active.promise;
        batches.clear();
        await media?.dispose();
      })();
    },
    async dispose() {
      await adapter.close();
      if (registry().get(request.request_id) === adapter) registry().delete(request.request_id);
    },
  };
  if (registry().has(request.request_id)) throw new Error("owner service tools already registered");
  registry().set(request.request_id, adapter);
  return adapter;
}

/** Null is deliberately the same refusal for every failed authority or lifetime check. */
export function relayServiceToolsOp(conversationId: string, input: unknown, waitMs = 20_000) {
  return withViewerOperation("relay.service-tools", async () => {
    const adapter = conversations().get(conversationId);
    if (!adapter?.available || registry().get(adapter.requestId) !== adapter
      || !adapter.readyForConversation) return null;
    try {
      const result = await adapter.op(relayServiceToolsSchema.parse(input), waitMs);
      const images = relayImages(result), guard = relayImageGuard(result);
      if (!images.length) return result;
      return withRelayImages({ ...result }, images, () => {
        if (conversations().get(conversationId) !== adapter || registry().get(adapter.requestId) !== adapter || !adapter.available)
          throw new Error("media_unavailable");
        guard?.();
      });
    }
    catch (error) { if (!adapter.available) return null; throw error; }
  });
}
